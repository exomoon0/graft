import * as http2 from "node:http2";
import { sha256 } from "./fs-util.js";

export interface PollCookie {
  name: string;
  value: string;
}

export interface PollResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  body: string;
}

export interface PollTransport {
  request(
    url: string,
    options: { headers: Record<string, string>; method?: string },
  ): Promise<PollResponse>;
  close(): Promise<void>;
  /** Drop every pooled socket after a network or proxy reset. */
  reset?(): void | Promise<void>;
}

export interface PollSnapshot {
  url: string;
  kind: "json" | "html" | "text";
  fetchedAt: string;
  hash: string;
  rows: SnapshotRow[];
}

export interface SnapshotRow {
  key: string;
  value: string;
  fields: Record<string, string>;
}

export interface RowChange {
  key: string;
  before: SnapshotRow;
  after: SnapshotRow;
  changedFields: string[];
}

export interface PollDiff {
  added: SnapshotRow[];
  removed: SnapshotRow[];
  changed: RowChange[];
  orderChanged: boolean;
  rowCount: { before: number; after: number };
}

export interface NewItemsEvent {
  url: string;
  at: string;
  status: number;
  added: SnapshotRow[];
  changed: RowChange[];
  removed: SnapshotRow[];
  before: number;
  after: number;
}

export interface PollResult {
  status: number | null;
  added: number;
  changed: number;
  removed: number;
  skipped: "in-flight" | "rate-limit" | null;
  error: string | null;
  nextPollAt: string | null;
}

export interface FastPollerOptions {
  url: string;
  headers?: Record<string, string>;
  cookies?: PollCookie[];
  cookieSource?: () => string | Promise<string>;
  intervalMs?: number;
  transport?: PollTransport;
  onNewItems?: (event: NewItemsEvent) => void | Promise<void>;
  /** Called after every poll attempt with the result and the current snapshot. */
  onPoll?: (result: PollResult, snapshot: PollSnapshot | null) => void | Promise<void>;
  /** Called when a transport, webhook, or hook error is observed. */
  onError?: (error: Error) => void | Promise<void>;
  webhook?: { url: string; headers?: Record<string, string>; timeoutMs?: number };
  fetchImpl?: typeof fetch;
  now?: () => number;
  jitterMs?: number;
  /** First backoff delay after a network or 5xx failure. Defaults to intervalMs. */
  backoffBaseMs?: number;
  /** Backoff ceiling. Defaults to 60 seconds. */
  backoffMaxMs?: number;
}

const MIN_INTERVAL_MS = 500;
const MAX_INTERVAL_MS = 5_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_BACKOFF_MAX_MS = 60_000;

export function cookieHeader(cookies: PollCookie[]): string {
  return cookies
    .filter((cookie) => cookie.name !== "")
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

export function clampInterval(intervalMs: number | undefined): number {
  if (intervalMs === undefined) return 1_000;
  if (!Number.isFinite(intervalMs)) {
    throw new Error("Poll interval must be a finite number of milliseconds");
  }
  if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
    throw new Error(`Poll interval must be between ${MIN_INTERVAL_MS}ms and ${MAX_INTERVAL_MS}ms`);
  }
  return Math.round(intervalMs);
}

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed - now);
}

function headerValue(value: string | string[] | number | undefined): string {
  if (Array.isArray(value)) return value.join(", ");
  return value === undefined ? "" : String(value);
}

function headerLookup(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return headerLookup(headers, name) !== undefined;
}

/**
 * Persistent HTTP/2 client. One session per origin is reused across polls and
 * replaced after GOAWAY or a socket error.
 */
export class Http2Transport implements PollTransport {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;

  constructor(options: { timeoutMs?: number; maxBodyBytes?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  }

  private sessionFor(origin: string): Promise<http2.ClientHttp2Session> {
    const existing = this.sessions.get(origin);
    if (existing && !existing.destroyed && !existing.closed) return Promise.resolve(existing);
    const session = http2.connect(origin);
    return new Promise<http2.ClientHttp2Session>((resolveSession, rejectSession) => {
      const timer = setTimeout(() => {
        session.destroy();
        rejectSession(new Error(`HTTP/2 session to ${origin} did not open in ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      session.once("connect", () => {
        clearTimeout(timer);
        this.sessions.set(origin, session);
        session.on("error", () => this.sessions.delete(origin));
        session.on("goaway", () => {
          this.sessions.delete(origin);
          session.close();
        });
        resolveSession(session);
      });
      session.once("error", (error) => {
        clearTimeout(timer);
        this.sessions.delete(origin);
        rejectSession(error);
      });
    });
  }

  async request(
    url: string,
    options: { headers: Record<string, string>; method?: string },
  ): Promise<PollResponse> {
    const target = new URL(url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error(`Unsupported poll URL scheme ${target.protocol}`);
    }
    const session = await this.sessionFor(target.origin);
    const headerMap: Record<string, string | number> = {
      ":method": options.method ?? "GET",
      ":path": `${target.pathname}${target.search}`,
      ":authority": target.host,
    };
    for (const [name, value] of Object.entries(options.headers)) {
      if (name.startsWith(":")) continue;
      headerMap[name.toLowerCase()] = value;
    }
    const stream = session.request(headerMap);
    stream.setTimeout(this.timeoutMs, () => {
      stream.close(http2.constants.NGHTTP2_CANCEL);
    });
    return new Promise<PollResponse>((resolveResponse, rejectResponse) => {
      let status = 0;
      let headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("response", (incoming) => {
        status = Number(incoming[":status"] ?? 0);
        headers = {};
        for (const [name, value] of Object.entries(incoming)) {
          if (name.startsWith(":")) continue;
          headers[name.toLowerCase()] = headerValue(value);
        }
      });
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > this.maxBodyBytes) {
          stream.close(http2.constants.NGHTTP2_CANCEL);
          rejectResponse(new Error(`Poll response exceeded ${this.maxBodyBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => {
        resolveResponse({
          url,
          status,
          headers,
          contentType: headers["content-type"] ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      stream.on("error", rejectResponse);
      stream.end();
    });
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch {
        // Already closed.
      }
    }
    this.sessions.clear();
  }

  /** Destroy every pooled session so the next poll dials a fresh socket. */
  reset(): void {
    for (const session of this.sessions.values()) {
      try {
        session.destroy();
      } catch {
        // Already destroyed.
      }
    }
    this.sessions.clear();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function primitive(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function flattenFields(value: unknown, prefix = ""): Record<string, string> {
  const fields: Record<string, string> = {};
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix === "" ? key : `${prefix}.${key}`;
      if (isRecord(item) || Array.isArray(item)) {
        const nested = flattenFields(item, name);
        if (Object.keys(nested).length === 0) fields[name] = JSON.stringify(item);
        else Object.assign(fields, nested);
      } else {
        fields[name] = primitive(item);
      }
    }
    return fields;
  }
  if (Array.isArray(value)) {
    fields[prefix || "items"] = JSON.stringify(value);
    return fields;
  }
  fields[prefix || "value"] = primitive(value);
  return fields;
}

function rowKey(fields: Record<string, string>, fallback: unknown): string {
  for (const candidate of ["id", "_id", "key", "slug", "code", "name"]) {
    const value = fields[candidate];
    if (value !== undefined && value !== "") return `${candidate}:${value}`;
  }
  return `sha:${sha256(JSON.stringify(fallback)).slice(0, 24)}`;
}

function jsonRows(value: unknown): SnapshotRow[] {
  let list: unknown[] | null = null;
  if (Array.isArray(value)) list = value;
  else if (isRecord(value)) {
    for (const key of ["items", "data", "results", "rows", "records", "list"]) {
      const candidate = value[key];
      if (Array.isArray(candidate)) {
        list = candidate;
        break;
      }
    }
  }
  if (list === null) list = [value];
  return list.map((item) => {
    const fields = flattenFields(item);
    return { key: rowKey(fields, item), value: JSON.stringify(item), fields };
  });
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'");
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function htmlCells(body: string): { cells: string[]; isHeader: boolean } {
  const cells: string[] = [];
  let isHeader = false;
  const cellPattern = /<t([dh])\b[^>]*>([\s\S]*?)<\/t\1>/gi;
  let cell: RegExpExecArray | null;
  while ((cell = cellPattern.exec(body)) !== null) {
    if ((cell[1] ?? "").toLowerCase() === "h") isHeader = true;
    cells.push(stripTags(cell[2] ?? ""));
  }
  return { cells, isHeader };
}

function htmlRowKey(dataId: string | undefined, header: string[] | null, cells: string[]): string {
  if (dataId) return `data-id:${dataId}`;
  if (header && header[0]) return `${header[0]}:${cells[0] ?? ""}`;
  return `row:${sha256(cells.join("|")).slice(0, 24)}`;
}

function htmlFields(header: string[] | null, cells: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  cells.forEach((value, index) => {
    fields[header?.[index] ?? `col${index}`] = value;
  });
  return fields;
}

function htmlRows(html: string): SnapshotRow[] {
  const rows: SnapshotRow[] = [];
  const rowPattern = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
  let header: string[] | null = null;
  let match: RegExpExecArray | null;
  while ((match = rowPattern.exec(html)) !== null) {
    const attributes = match[1] ?? "";
    const { cells, isHeader } = htmlCells(match[2] ?? "");
    if (cells.length === 0) continue;
    if (isHeader && header === null) {
      header = cells;
      continue;
    }
    const dataId = /data-(?:id|key|slug)\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1];
    rows.push({
      key: htmlRowKey(dataId, header, cells),
      value: cells.join(" | "),
      fields: htmlFields(header, cells),
    });
  }
  return rows;
}

export function snapshotFromResponse(response: PollResponse, now = Date.now()): PollSnapshot {
  const body = response.body;
  const contentType = response.contentType.toLowerCase();
  let kind: PollSnapshot["kind"] = "text";
  let rows: SnapshotRow[] = [];
  const trimmed = body.trim();
  if (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      kind = "json";
      rows = jsonRows(parsed);
    } catch {
      kind = "text";
    }
  }
  if (kind === "text" && (contentType.includes("html") || /<tr\b/i.test(body))) {
    kind = "html";
    rows = htmlRows(body);
  }
  if (kind === "text" && rows.length === 0) {
    rows = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => ({
        key: `line:${sha256(line).slice(0, 24)}`,
        value: line,
        fields: { line },
      }));
  }
  return {
    url: response.url,
    kind,
    fetchedAt: new Date(now).toISOString(),
    hash: sha256(body),
    rows,
  };
}

export function diffSnapshots(previous: PollSnapshot, next: PollSnapshot): PollDiff {
  const before = new Map(previous.rows.map((row) => [row.key, row]));
  const after = new Map(next.rows.map((row) => [row.key, row]));
  const added: SnapshotRow[] = [];
  const changed: RowChange[] = [];
  const removed: SnapshotRow[] = [];
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) {
      added.push(row);
      continue;
    }
    if (old.value !== row.value) {
      const changedFields: string[] = [];
      const fieldNames = new Set([...Object.keys(old.fields), ...Object.keys(row.fields)]);
      for (const name of fieldNames) {
        if (old.fields[name] !== row.fields[name]) changedFields.push(name);
      }
      changed.push({ key, before: old, after: row, changedFields });
    }
  }
  for (const [key, row] of before) {
    if (!after.has(key)) removed.push(row);
  }
  const beforeOrder = previous.rows.map((row) => row.key);
  const afterOrder = next.rows.map((row) => row.key);
  const orderChanged = beforeOrder.join("\u0000") !== afterOrder.join("\u0000");
  return {
    added,
    removed,
    changed,
    orderChanged,
    rowCount: { before: previous.rows.length, after: next.rows.length },
  };
}

function assertLocalWebhook(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Poll webhook must be an http or https URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Poll webhook must stay on loopback; got ${host}. Use a local listener and forward elsewhere if needed.`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyDiff(after: number): PollDiff {
  return {
    added: [],
    removed: [],
    changed: [],
    orderChanged: false,
    rowCount: { before: 0, after },
  };
}

/**
 * Sub-second HTTP/2 diff poller. Polls one explicitly configured endpoint using
 * local session cookies, conditional requests, and bounded backoff, compares
 * rows with the previous snapshot, and fires callbacks or a loopback webhook
 * when new rows appear.
 */
export class FastPoller {
  readonly url: string;
  readonly intervalMs: number;
  private readonly options: FastPollerOptions;
  private readonly transport: PollTransport;
  private readonly clock: () => number;
  private snapshot: PollSnapshot | null = null;
  private etag: string | null = null;
  private lastModified: string | null = null;
  private failures = 0;
  private nextAllowedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private closed = false;

  constructor(options: FastPollerOptions) {
    const parsed = new URL(options.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Poll URL must use http or https");
    }
    if (options.webhook) assertLocalWebhook(options.webhook.url);
    this.url = options.url;
    this.options = options;
    this.intervalMs = clampInterval(options.intervalMs);
    this.transport = options.transport ?? new Http2Transport();
    this.clock = options.now ?? (() => Date.now());
  }

  getSnapshot(): PollSnapshot | null {
    return this.snapshot ? structuredClone(this.snapshot) : null;
  }

  private async headers(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      accept: "application/json, text/html;q=0.9, */*;q=0.8",
      "accept-encoding": "identity",
      "cache-control": "no-cache",
      ...(this.options.headers ?? {}),
    };
    if (this.etag && !hasHeader(headers, "if-none-match")) headers["if-none-match"] = this.etag;
    if (this.lastModified && !hasHeader(headers, "if-modified-since")) {
      headers["if-modified-since"] = this.lastModified;
    }
    const cookie =
      this.options.cookieSource !== undefined
        ? await this.options.cookieSource()
        : cookieHeader(this.options.cookies ?? []);
    if (cookie !== "") {
      headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie;
    }
    return headers;
  }

  private rememberValidators(headers: Record<string, string>, replace: boolean): void {
    const etag = headerLookup(headers, "etag");
    if (etag !== undefined || replace) this.etag = etag?.trim() || null;
    const lastModified = headerLookup(headers, "last-modified");
    if (lastModified !== undefined || replace) this.lastModified = lastModified?.trim() || null;
  }

  private async notify(event: NewItemsEvent): Promise<void> {
    if (this.options.onNewItems) await this.options.onNewItems(event);
    const webhook = this.options.webhook;
    if (!webhook) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), webhook.timeoutMs ?? 5_000);
    try {
      await (this.options.fetchImpl ?? fetch)(webhook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(webhook.headers ?? {}),
        },
        body: JSON.stringify(event),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private jitter(): number {
    return this.options.jitterMs ? Math.round(Math.random() * this.options.jitterMs) : 0;
  }

  private failBackoff(): number {
    this.failures += 1;
    const base = Math.max(1, this.options.backoffBaseMs ?? this.intervalMs);
    const ceiling = Math.max(base, this.options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS);
    return Math.round(Math.min(ceiling, base * 2 ** Math.max(0, this.failures - 1)));
  }

  private async reportError(error: unknown): Promise<void> {
    if (!this.options.onError) return;
    try {
      await this.options.onError(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // A reporting callback must never break polling.
    }
  }

  private async finish(result: PollResult): Promise<PollResult> {
    if (!this.options.onPoll) return result;
    try {
      await this.options.onPoll(result, this.getSnapshot());
    } catch (error) {
      await this.reportError(error);
    }
    return result;
  }

  private rateLimitResult(response: PollResponse, now: number): PollResult {
    this.failures = 0;
    const waitMs =
      parseRetryAfter(headerLookup(response.headers, "retry-after"), now) ?? this.intervalMs;
    this.nextAllowedAt = now + Math.max(this.intervalMs, waitMs);
    return {
      status: response.status,
      added: 0,
      changed: 0,
      removed: 0,
      skipped: "rate-limit",
      error: `HTTP ${response.status}; waiting until ${new Date(this.nextAllowedAt).toISOString()}`,
      nextPollAt: new Date(this.nextAllowedAt).toISOString(),
    };
  }

  private notModifiedResult(response: PollResponse, now: number): PollResult {
    this.failures = 0;
    this.rememberValidators(response.headers, false);
    this.nextAllowedAt = now + this.intervalMs + this.jitter();
    return {
      status: 304,
      added: 0,
      changed: 0,
      removed: 0,
      skipped: null,
      error: null,
      nextPollAt: new Date(this.nextAllowedAt).toISOString(),
    };
  }

  private errorStatusResult(response: PollResponse, now: number): PollResult {
    if (response.status >= 500) {
      this.nextAllowedAt = now + this.failBackoff();
    } else {
      this.failures = 0;
      this.nextAllowedAt = now + this.intervalMs;
    }
    return {
      status: response.status,
      added: 0,
      changed: 0,
      removed: 0,
      skipped: null,
      error: `HTTP ${response.status}`,
      nextPollAt: new Date(this.nextAllowedAt).toISOString(),
    };
  }

  private async successResult(response: PollResponse, now: number): Promise<PollResult> {
    this.failures = 0;
    this.rememberValidators(response.headers, true);
    const next = snapshotFromResponse(response, now);
    const previous = this.snapshot;
    this.snapshot = next;
    const diff = previous ? diffSnapshots(previous, next) : emptyDiff(next.rows.length);
    this.nextAllowedAt = now + this.intervalMs + this.jitter();
    if (previous && (diff.added.length > 0 || diff.changed.length > 0)) {
      await this.notify({
        url: this.url,
        at: new Date(now).toISOString(),
        status: response.status,
        added: diff.added,
        changed: diff.changed,
        removed: diff.removed,
        before: diff.rowCount.before,
        after: diff.rowCount.after,
      });
    }
    return {
      status: response.status,
      added: diff.added.length,
      changed: diff.changed.length,
      removed: diff.removed.length,
      skipped: null,
      error: null,
      nextPollAt: new Date(this.nextAllowedAt).toISOString(),
    };
  }

  private async handleResponse(response: PollResponse, now: number): Promise<PollResult> {
    if (response.status === 429 || response.status === 503)
      return this.rateLimitResult(response, now);
    if (response.status === 304) return this.notModifiedResult(response, now);
    if (response.status < 200 || response.status >= 300)
      return this.errorStatusResult(response, now);
    return this.successResult(response, now);
  }

  async pollOnce(): Promise<PollResult> {
    const now = this.clock();
    if (this.inFlight) {
      return this.finish({
        status: null,
        added: 0,
        changed: 0,
        removed: 0,
        skipped: "in-flight",
        error: null,
        nextPollAt: null,
      });
    }
    if (now < this.nextAllowedAt) {
      return this.finish({
        status: null,
        added: 0,
        changed: 0,
        removed: 0,
        skipped: "rate-limit",
        error: null,
        nextPollAt: new Date(this.nextAllowedAt).toISOString(),
      });
    }
    this.inFlight = true;
    try {
      const response = await this.transport.request(this.url, { headers: await this.headers() });
      return await this.finish(await this.handleResponse(response, now));
    } catch (error) {
      this.nextAllowedAt = now + this.failBackoff();
      await this.reportError(error);
      return this.finish({
        status: null,
        added: 0,
        changed: 0,
        removed: 0,
        skipped: null,
        error: errorMessage(error),
        nextPollAt: new Date(this.nextAllowedAt).toISOString(),
      });
    } finally {
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer || this.closed) return;
    const loop = async (): Promise<void> => {
      await this.pollOnce();
      if (this.closed) return;
      const wait = Math.max(0, this.nextAllowedAt - this.clock());
      this.timer = setTimeout(() => {
        void loop();
      }, wait);
      this.timer.unref();
    };
    this.timer = setTimeout(() => {
      void loop();
    }, 0);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.transport.close();
  }
}
