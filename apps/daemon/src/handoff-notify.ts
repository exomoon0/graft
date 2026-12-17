// Optional out-of-band notifications when a tab starts waiting on the user (a sign-in, a check,
// a go-ahead). One configured provider is called: a generic JSON webhook, ntfy or Pushover.
// The durable outbox dedupes by entry, retries failures with backoff, defers during quiet hours,
// and only notifies for explicitly allowlisted sites. The push payload carries only an opaque
// request id and a generic redacted lock-screen line; no tab details, URL, message, cookie, token
// or provider credential ever enters the payload or a provider URL. A one-tap link opens a
// redacted preview at /remote-view/requests/<id>; a same-origin POST exchanges it for a
// short-lived viewer session token (never a query-string bearer token).
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecretText } from "@graft/protocol";
import type { AttentionEntry } from "./attention-queue.js";
import {
  REMOTE_REQUEST_ID,
  REMOTE_SESSION_DEFAULT_TTL_SECONDS,
  REMOTE_SESSION_MAX_TTL_SECONDS,
  REMOTE_SESSION_MIN_TTL_SECONDS,
  createRemoteViewRequestId,
  loadRemoteSessionSecret,
  normalizeRemoteViewBaseUrl,
  remoteViewLink,
} from "./remote-session-token.js";
import { RemoteViewStore } from "./remote-view-store.js";
import {
  postPinned,
  resolveWebhook,
  type Pinned,
  type PostResult,
  type Resolve,
} from "./webhook-guard.js";

export const HANDOFF_NOTIFY_FILE = "handoff-notify.json";
export const HANDOFF_OUTBOX_FILE = "handoff-outbox.json";
export const DEFAULT_NOTIFY_TIMEOUT_MS = 5_000;
export const MIN_NOTIFY_TIMEOUT_MS = 500;
export const MAX_NOTIFY_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const MIN_MAX_ATTEMPTS = 1;
export const MAX_MAX_ATTEMPTS = 10;
export const DEFAULT_RETRY_BASE_MS = 5_000;
export const MIN_RETRY_BASE_MS = 500;
export const MAX_RETRY_BASE_MS = 60_000;
export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
export const DEFAULT_PUSHOVER_URL = "https://api.pushover.net/1/messages.json";
export const LOCK_SCREEN_TITLE = "Graft needs you";
export const LOCK_SCREEN_MESSAGE = "Open Graft to review this request.";

export type HandoffNotifyProvider = "webhook" | "ntfy" | "pushover";

export interface QuietHours {
  start: string;
  end: string;
  timezone: string;
}

export interface HandoffNotifyConfig {
  provider: HandoffNotifyProvider;
  remoteViewBaseUrl: string;
  allowedSites: string[];
  url?: string;
  topic?: string;
  token?: string;
  user?: string;
  quietHours?: QuietHours;
  linkTtlSeconds: number;
  timeoutMs: number;
  maxAttempts: number;
  retryBaseMs: number;
}

export interface HandoffNotificationPayload {
  event: "handoff.requested";
  requestId: string;
  title: string;
  message: string;
  link: string;
  expiresAt: string;
}

export interface NotifySendDeps {
  resolve?: Resolve;
  post?: (
    pinned: Pinned,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ) => Promise<PostResult>;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface NotifyOutcome {
  queued?: boolean;
  deduped?: boolean;
  skipped?: string;
  requestId?: string;
  nextAttemptAt?: string;
}

export interface HandoffNotifier {
  notify(entry: AttentionEntry, at?: Date): Promise<NotifyOutcome>;
  processDue(at?: Date): Promise<{ attempted: number; delivered: number; failed: number }>;
  close(): void;
}

export interface HandoffNotifierOptions {
  directory: string;
  env?: NodeJS.ProcessEnv;
  deps?: NotifySendDeps;
  log?: (line: string) => void;
  autoSchedule?: boolean;
}

interface OutboxItem {
  requestId: string;
  dedupeKey: string;
  site: string;
  createdAt: string;
  expiresAt: string;
  attempts: number;
  nextAttemptAt: string;
  status: "pending" | "delivered" | "failed";
  lastError?: string;
}

interface NotifyRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

const TOP_KEYS = new Set([
  "provider",
  "remoteViewBaseUrl",
  "allowedSites",
  "url",
  "topic",
  "token",
  "user",
  "quietHours",
  "linkTtlSeconds",
  "timeoutMs",
  "maxAttempts",
  "retryBaseMs",
]);
const QUIET_KEYS = new Set(["start", "end", "timezone"]);
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SITE_NAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const RETENTION_MS = 24 * 60 * 60 * 1000;

function configError(message: string): Error {
  return new Error(`handoff notify config: ${message}`);
}

function httpUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw configError(`${field} is required.`);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw configError(`${field} must be an http(s) URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw configError(`${field} must be an http(s) URL.`);
  if (url.username || url.password) throw configError(`${field} must not carry a user name.`);
  if (url.search || url.hash)
    throw configError(
      `${field} must not carry a query string or fragment (no credentials in URLs).`,
    );
  return url.toString();
}

function optionalString(
  raw: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw configError(`${key} must be a string.`);
  if (value.length > max) throw configError(`${key} is too long.`);
  return value.trim();
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw configError("numeric settings must be numbers.");
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function parseAllowedSites(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw configError("allowedSites must list at least one site (explicit opt-in).");
  const sites: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim())
      throw configError("allowedSites entries must be site names.");
    const site = item
      .trim()
      .toLowerCase()
      .replace(/^www\./, "");
    if (site.length > 253 || !SITE_NAME.test(site))
      throw configError(`allowedSites entry ${JSON.stringify(item)} is not a site name.`);
    if (!sites.includes(site)) sites.push(site);
  }
  return sites;
}

function parseClock(value: unknown, field: string): string {
  if (typeof value !== "string" || !HH_MM.test(value)) throw configError(`${field} must be HH:MM.`);
  return value;
}

function parseTimezone(value: unknown): string {
  const timezone = typeof value === "string" ? value.trim() : "UTC";
  if (!timezone) throw configError("quietHours.timezone must be an IANA zone name.");
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
  } catch {
    throw configError("quietHours.timezone is not a valid time zone.");
  }
  return timezone;
}

function parseQuietHours(raw: unknown): QuietHours {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw configError("quietHours must be an object.");
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!QUIET_KEYS.has(key)) throw configError(`quietHours has unknown key ${key}.`);
  const start = parseClock(record.start, "quietHours.start");
  const end = parseClock(record.end, "quietHours.end");
  if (start === end) throw configError("quietHours.start and end must differ.");
  return { start, end, timezone: parseTimezone(record.timezone) };
}

function parseProvider(raw: Record<string, unknown>): Partial<HandoffNotifyConfig> {
  const provider = raw.provider;
  if (provider === "webhook") return { provider, url: httpUrl(raw.url, "url") };
  if (provider === "ntfy") {
    const topic = optionalString(raw, "topic", 64);
    if (!topic || !/^[A-Za-z0-9_-]{1,64}$/.test(topic))
      throw configError("ntfy needs a topic of letters, digits, _ or -.");
    const token = optionalString(raw, "token", 500);
    return {
      provider,
      topic,
      ...(raw.url !== undefined ? { url: httpUrl(raw.url, "url") } : {}),
      ...(token ? { token } : {}),
    };
  }
  if (provider === "pushover") {
    const token = optionalString(raw, "token", 500);
    const user = optionalString(raw, "user", 500);
    if (!token || !user) throw configError("pushover needs token and user.");
    return {
      provider,
      token,
      user,
      ...(raw.url !== undefined ? { url: httpUrl(raw.url, "url") } : {}),
    };
  }
  throw configError("provider must be webhook, ntfy or pushover.");
}

/** Validates the JSON config; unknown keys and unsafe URLs fail closed. */
export function parseHandoffNotifyConfig(raw: unknown): HandoffNotifyConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw configError("config must be a JSON object.");
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!TOP_KEYS.has(key)) throw configError(`unknown key ${key}.`);
  const provider = parseProvider(record);
  const providerName = provider.provider;
  if (!providerName) throw configError("provider must be webhook, ntfy or pushover.");
  const remoteViewBaseUrl = normalizeRemoteViewBaseUrl(
    typeof record.remoteViewBaseUrl === "string" ? record.remoteViewBaseUrl : "",
  );
  const quietHours =
    record.quietHours === undefined ? undefined : parseQuietHours(record.quietHours);
  return {
    ...provider,
    provider: providerName,
    remoteViewBaseUrl,
    allowedSites: parseAllowedSites(record.allowedSites),
    ...(quietHours ? { quietHours } : {}),
    linkTtlSeconds: boundedNumber(
      record.linkTtlSeconds,
      REMOTE_SESSION_DEFAULT_TTL_SECONDS,
      REMOTE_SESSION_MIN_TTL_SECONDS,
      REMOTE_SESSION_MAX_TTL_SECONDS,
    ),
    timeoutMs: boundedNumber(
      record.timeoutMs,
      DEFAULT_NOTIFY_TIMEOUT_MS,
      MIN_NOTIFY_TIMEOUT_MS,
      MAX_NOTIFY_TIMEOUT_MS,
    ),
    maxAttempts: boundedNumber(
      record.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      MIN_MAX_ATTEMPTS,
      MAX_MAX_ATTEMPTS,
    ),
    retryBaseMs: boundedNumber(
      record.retryBaseMs,
      DEFAULT_RETRY_BASE_MS,
      MIN_RETRY_BASE_MS,
      MAX_RETRY_BASE_MS,
    ),
  };
}

function parseConfigText(text: string, source: string): HandoffNotifyConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw configError(`${source} is not valid JSON.`);
  }
  return parseHandoffNotifyConfig(parsed);
}

/** Reads GRAFT_HANDOFF_NOTIFY JSON or `<dataDir>/handoff-notify.json`; absent means no-op. */
export async function loadHandoffNotifyConfig(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HandoffNotifyConfig | undefined> {
  const inline = env.GRAFT_HANDOFF_NOTIFY?.trim();
  if (inline) return parseConfigText(inline, "GRAFT_HANDOFF_NOTIFY");
  let text: string;
  try {
    text = await readFile(join(directory, HANDOFF_NOTIFY_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return parseConfigText(text, HANDOFF_NOTIFY_FILE);
}

function localMinutes(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
  return (hour % 24) * 60 + minute;
}

function minutesOf(hhmm: string): number {
  const [hour, minute] = hhmm.split(":").map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

function inQuietHours(at: Date, quiet: QuietHours): boolean {
  const now = localMinutes(at, quiet.timezone);
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** The next instant quiet hours end, or undefined when the instant is not quiet. */
export function quietHoursEnd(at: Date, quiet: QuietHours | undefined): Date | undefined {
  if (!quiet || !inQuietHours(at, quiet)) return undefined;
  const end = minutesOf(quiet.end);
  const candidate = new Date(at.getTime());
  for (let step = 0; step < 26 * 60; step++) {
    candidate.setTime(candidate.getTime() + 60_000);
    if (localMinutes(candidate, quiet.timezone) === end) return candidate;
  }
  return new Date(at.getTime() + 12 * 60 * 60 * 1000);
}

function siteOf(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The allowlisted push payload: only an opaque request id, generic text and its preview link. */
export function buildHandoffNotificationPayload(
  input: { requestId: string; expiresAt: string },
  config: Pick<HandoffNotifyConfig, "remoteViewBaseUrl">,
): HandoffNotificationPayload {
  return {
    event: "handoff.requested",
    requestId: input.requestId,
    title: LOCK_SCREEN_TITLE,
    message: LOCK_SCREEN_MESSAGE,
    link: remoteViewLink(config.remoteViewBaseUrl, input.requestId),
    expiresAt: input.expiresAt,
  };
}

function ntfyRequest(
  config: HandoffNotifyConfig,
  payload: HandoffNotificationPayload,
): NotifyRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.token) headers.authorization = `Bearer ${config.token}`;
  return {
    url: config.url ?? DEFAULT_NTFY_SERVER,
    headers,
    body: JSON.stringify({
      topic: config.topic,
      title: payload.title,
      message: payload.message,
      click: payload.link,
      actions: [{ action: "view", label: "Open Graft", url: payload.link }],
      tags: ["bell"],
      priority: 4,
    }),
  };
}

function pushoverRequest(
  config: HandoffNotifyConfig,
  payload: HandoffNotificationPayload,
): NotifyRequest {
  const form = new URLSearchParams({
    token: config.token ?? "",
    user: config.user ?? "",
    title: payload.title,
    message: payload.message,
    url: payload.link,
    url_title: "Open Graft",
  });
  return {
    url: config.url ?? DEFAULT_PUSHOVER_URL,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  };
}

/** The exact HTTP request a provider gets; provider credentials stay in headers/form bodies. */
export function handoffNotifyRequest(
  config: HandoffNotifyConfig,
  payload: HandoffNotificationPayload,
): NotifyRequest {
  if (config.provider === "webhook")
    return {
      url: config.url ?? "",
      headers: {
        "content-type": "application/json",
        "X-Graft-Event": "handoff.requested",
      },
      body: JSON.stringify(payload),
    };
  if (config.provider === "ntfy") return ntfyRequest(config, payload);
  return pushoverRequest(config, payload);
}

async function sendRequest(
  config: HandoffNotifyConfig,
  payload: HandoffNotificationPayload,
  deps: NotifySendDeps,
): Promise<{ delivered: boolean; error?: string }> {
  const request = handoffNotifyRequest(config, payload);
  const pinned = await resolveWebhook(request.url, deps.resolve);
  const result = await (deps.post ?? postPinned)(
    pinned,
    request.headers,
    request.body,
    config.timeoutMs,
  );
  if (result.status >= 200 && result.status < 300) return { delivered: true };
  if (result.status >= 300 && result.status < 400)
    return { delivered: false, error: `HTTP ${result.status} redirect was not followed` };
  return { delivered: false, error: `HTTP ${result.status}` };
}

function configSecrets(config: HandoffNotifyConfig | undefined): string[] {
  if (!config) return [];
  return [config.token, config.user].filter(
    (value): value is string => !!value && value.length >= 4,
  );
}

function redactError(error: unknown, secrets: readonly string[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) message = message.replaceAll(secret, "<redacted>");
  return scrubSecretText(message)
    .replace(/https?:\/\/\S+/g, "<url>")
    .slice(0, 300);
}

function logLine(deps: NotifySendDeps, options: HandoffNotifierOptions, line: string): void {
  const log = options.log ?? deps.log ?? ((text: string) => console.error(text));
  log(`[graft] handoff notify: ${line}`);
}

interface NotifierContext {
  options: HandoffNotifierOptions;
  deps: NotifySendDeps;
  now: () => Date;
  autoSchedule: boolean;
  previews: RemoteViewStore;
  outboxPath: string;
  loaded: boolean;
  items: Map<string, OutboxItem>;
  writing: Promise<unknown>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function createNotifierContext(options: HandoffNotifierOptions): NotifierContext {
  const deps = options.deps ?? {};
  const now = deps.now ?? (() => new Date());
  return {
    options,
    deps,
    now,
    autoSchedule: options.autoSchedule !== false,
    previews: new RemoteViewStore(options.directory, () => now().getTime()),
    outboxPath: join(options.directory, HANDOFF_OUTBOX_FILE),
    loaded: false,
    items: new Map(),
    writing: Promise.resolve(),
    timer: undefined,
  };
}

async function loadOutbox(ctx: NotifierContext): Promise<void> {
  if (ctx.loaded) return;
  ctx.loaded = true;
  try {
    const raw = JSON.parse(await readFile(ctx.outboxPath, "utf8")) as { items?: unknown };
    if (!Array.isArray(raw?.items)) return;
    for (const item of raw.items as OutboxItem[]) {
      if (item && typeof item.requestId === "string" && typeof item.dedupeKey === "string")
        ctx.items.set(item.requestId, item);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function saveOutbox(ctx: NotifierContext, at: number): Promise<void> {
  for (const [id, item] of ctx.items) {
    if (Date.parse(item.expiresAt) + RETENTION_MS <= at) ctx.items.delete(id);
  }
  const text =
    JSON.stringify(
      {
        version: 1,
        items: [...ctx.items.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      },
      null,
      2,
    ) + "\n";
  ctx.writing = ctx.writing
    .then(() => mkdir(ctx.options.directory, { recursive: true, mode: 0o700 }))
    .then(async () => {
      const temporary = `${ctx.outboxPath}.${process.pid}.tmp`;
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, ctx.outboxPath);
    })
    .catch(() => undefined);
  return ctx.writing as Promise<void>;
}

function schedule(ctx: NotifierContext): void {
  if (!ctx.autoSchedule || ctx.timer) return;
  const at = ctx.now().getTime();
  let earliest = Number.POSITIVE_INFINITY;
  for (const item of ctx.items.values()) {
    if (item.status !== "pending") continue;
    const due = Date.parse(item.nextAttemptAt);
    if (Number.isFinite(due) && due < earliest) earliest = due;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(1, Math.min(earliest - at, 2 ** 31 - 1));
  ctx.timer = setTimeout(() => {
    ctx.timer = undefined;
    void processDue(ctx, ctx.now()).catch(() => undefined);
  }, delay);
  ctx.timer.unref?.();
}

async function loadNotifyConfig(ctx: NotifierContext): Promise<HandoffNotifyConfig | undefined> {
  try {
    return await loadHandoffNotifyConfig(ctx.options.directory, ctx.options.env);
  } catch (error) {
    logLine(ctx.deps, ctx.options, `config error: ${redactError(error, [])}`);
    return undefined;
  }
}

async function deliverItem(
  ctx: NotifierContext,
  item: OutboxItem,
  config: HandoffNotifyConfig,
  at: Date,
): Promise<boolean> {
  const payload = buildHandoffNotificationPayload(
    { requestId: item.requestId, expiresAt: item.expiresAt },
    config,
  );
  item.attempts += 1;
  let delivered = false;
  try {
    const outcome = await sendRequest(config, payload, ctx.deps);
    if (outcome.delivered) {
      item.status = "delivered";
      delete item.lastError;
      delivered = true;
    } else {
      item.lastError = redactError(outcome.error ?? "not delivered", configSecrets(config));
    }
  } catch (error) {
    item.lastError = redactError(error, configSecrets(config));
  }
  if (!delivered) {
    if (item.attempts >= config.maxAttempts) item.status = "failed";
    else {
      const backoff = Math.min(config.retryBaseMs * 2 ** (item.attempts - 1), MAX_RETRY_BASE_MS);
      item.nextAttemptAt = new Date(at.getTime() + backoff).toISOString();
    }
    logLine(
      ctx.deps,
      ctx.options,
      `attempt ${item.attempts} failed: ${item.lastError ?? "not delivered"}`,
    );
  }
  return delivered;
}

async function processDue(
  ctx: NotifierContext,
  at: Date = ctx.now(),
  configOverride?: HandoffNotifyConfig,
): Promise<{ attempted: number; delivered: number; failed: number }> {
  const config = configOverride ?? (await loadNotifyConfig(ctx));
  if (!config) return { attempted: 0, delivered: 0, failed: 0 };
  await loadOutbox(ctx);
  const due = [...ctx.items.values()].filter(
    (item) => item.status === "pending" && Date.parse(item.nextAttemptAt) <= at.getTime(),
  );
  let delivered = 0;
  let failed = 0;
  for (const item of due) {
    const quietEnd = quietHoursEnd(at, config.quietHours);
    if (quietEnd) {
      item.nextAttemptAt = quietEnd.toISOString();
      continue;
    }
    if (await deliverItem(ctx, item, config, at)) delivered += 1;
    else failed += 1;
  }
  await saveOutbox(ctx, at.getTime());
  schedule(ctx);
  return { attempted: due.length, delivered, failed };
}

function findDeduped(ctx: NotifierContext, entryId: string): OutboxItem | undefined {
  for (const item of ctx.items.values()) if (item.dedupeKey === entryId) return item;
  return undefined;
}

async function queueEntry(
  ctx: NotifierContext,
  entry: AttentionEntry,
  config: HandoffNotifyConfig,
  at: Date,
  site: string,
): Promise<NotifyOutcome> {
  await loadRemoteSessionSecret(ctx.options.directory, ctx.options.env);
  await loadOutbox(ctx);
  const existing = findDeduped(ctx, entry.id);
  if (existing) {
    await processDue(ctx, at, config);
    return {
      queued: false,
      deduped: true,
      requestId: existing.requestId,
      nextAttemptAt: existing.nextAttemptAt,
    };
  }
  // The unified request id is the attention entry id when it fits the opaque path format, so
  // approvals/NDJSON, MCP events and the one-tap link all name the same request.
  const requestId = REMOTE_REQUEST_ID.test(entry.id) ? entry.id : createRemoteViewRequestId();
  const quietEnd = quietHoursEnd(at, config.quietHours);
  // A quiet-hours deferral must not leave a link that expires before it is delivered:
  // the link's TTL starts when quiet hours end (or now when not quiet).
  const expiryBase = quietEnd && quietEnd.getTime() > at.getTime() ? quietEnd : at;
  const expiresAt = new Date(expiryBase.getTime() + config.linkTtlSeconds * 1000);
  const record = await ctx.previews.create(entry, requestId, at, config.linkTtlSeconds, expiresAt);
  const item: OutboxItem = {
    requestId: record.requestId,
    dedupeKey: entry.id,
    site,
    createdAt: at.toISOString(),
    expiresAt: record.expiresAt,
    attempts: 0,
    nextAttemptAt: (quietEnd ?? at).toISOString(),
    status: "pending",
  };
  ctx.items.set(item.requestId, item);
  await saveOutbox(ctx, at.getTime());
  await processDue(ctx, at, config);
  return {
    queued: true,
    requestId: item.requestId,
    nextAttemptAt: item.nextAttemptAt,
  };
}

async function notifyEntry(
  ctx: NotifierContext,
  entry: AttentionEntry,
  at: Date = ctx.now(),
): Promise<NotifyOutcome> {
  let config: HandoffNotifyConfig | undefined;
  try {
    config = await loadHandoffNotifyConfig(ctx.options.directory, ctx.options.env);
    if (!config) return { skipped: "not configured" };
    const site = siteOf(entry.url);
    if (!site || !config.allowedSites.includes(site))
      return { skipped: "site is not in allowedSites" };
    return await queueEntry(ctx, entry, config, at, site);
  } catch (error) {
    logLine(ctx.deps, ctx.options, `failed: ${redactError(error, configSecrets(config))}`);
    return { skipped: "notify failed" };
  }
}

function closeNotifier(ctx: NotifierContext): void {
  if (ctx.timer) clearTimeout(ctx.timer);
  ctx.timer = undefined;
}

/** Creates the durable, fail-safe notifier; absent config is a silent no-op. */
export function createHandoffNotifier(options: HandoffNotifierOptions): HandoffNotifier {
  const ctx = createNotifierContext(options);
  const notifier: HandoffNotifier = {
    notify: (entry, at) => notifyEntry(ctx, entry, at),
    processDue: (at) => processDue(ctx, at),
    close: () => closeNotifier(ctx),
  };
  if (ctx.autoSchedule) {
    // Resume durable pending work after a daemon restart.
    void loadOutbox(ctx)
      .then(() => processDue(ctx, ctx.now()))
      .catch(() => undefined);
  }
  return notifier;
}
