// Durable preview records for one-tap remote-view links. A record is keyed by an opaque request
// id, holds only redacted details (URL reduced to origin+path, text scrubbed, no cookies or form
// values), expires, and is marked opened/dismissed by the POST exchange. The push notification
// never carries these details or any token.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecretText } from "@graft/protocol";
import type { AttentionEntry } from "./attention-queue.js";
import { humanRequestFromRecord } from "./human-request.js";
import {
  REMOTE_REQUEST_ID,
  REMOTE_SESSION_DEFAULT_TTL_SECONDS,
  REMOTE_SESSION_MAX_TTL_SECONDS,
  REMOTE_SESSION_MIN_TTL_SECONDS,
} from "./remote-session-token.js";

export const REMOTE_VIEW_FILE = "remote-view-requests.json";
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 500;

export type RemoteViewStatus = "pending" | "opened" | "dismissed";

export interface RemoteViewRecord {
  requestId: string;
  entryId: string;
  kind: string;
  site: string;
  title: string;
  message: string;
  url: string;
  since: string;
  createdAt: string;
  expiresAt: string;
  status: RemoteViewStatus;
  /** Exact browser profile id and tab the request is bound to. */
  profile: string;
  profileName?: string;
  /** Owning host name: another host refuses to open or hand back this live tab. */
  host?: string;
  groupId?: number;
  groupTitle?: string;
  tabId: number;
  /** Expected page state verified before opening and on hand-back. */
  expectedUrl?: string;
  expectedOrigin?: string;
  /** Auth handoffs: the exact account observed on the destination profile. */
  expectedAccount?: string;
  /** Destructive handoffs: the observable confirmation text/signal. */
  confirmation?: string;
  /** Cliff-edge commitment label ("Pay $42.10"). */
  actionLabel?: string;
}

export interface RemoteViewPreview {
  requestId: string;
  kind: string;
  site: string;
  title: string;
  message: string;
  url: string;
  since: string;
  expiresAt: string;
  status: RemoteViewStatus;
  profile: string;
  profileName?: string;
  host?: string;
  groupId?: number;
  groupTitle?: string;
  tabId: number;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
  /** The one typed HumanRequest shared with attention, approvals, MCP and CLI. */
  request: import("@graft/protocol").HumanRequest;
}

export class RemoteViewStoreError extends Error {
  constructor(
    readonly code: "not_found" | "expired" | "dismissed" | "opened" | "invalid",
    message: string,
  ) {
    super(message);
  }
}

function cleanText(value: string, max: number): string {
  return scrubSecretText(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function safeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 2048);
  } catch {
    return "";
  }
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

function originOf(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function toPreview(record: RemoteViewRecord): RemoteViewPreview {
  return {
    requestId: record.requestId,
    kind: record.kind,
    site: record.site,
    title: record.title,
    message: record.message,
    url: record.url,
    since: record.since,
    expiresAt: record.expiresAt,
    status: record.status,
    profile: record.profile,
    ...(record.profileName ? { profileName: record.profileName } : {}),
    ...(record.host ? { host: record.host } : {}),
    ...(record.groupId !== undefined ? { groupId: record.groupId } : {}),
    ...(record.groupTitle ? { groupTitle: record.groupTitle } : {}),
    tabId: record.tabId,
    ...(record.expectedAccount ? { expectedAccount: record.expectedAccount } : {}),
    ...(record.confirmation ? { confirmation: record.confirmation } : {}),
    ...(record.actionLabel ? { actionLabel: record.actionLabel } : {}),
    request: humanRequestFromRecord(record),
  };
}

export class RemoteViewStore {
  private loaded = false;
  private records = new Map<string, RemoteViewRecord>();
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly directory: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private get path(): string {
    return join(this.directory, REMOTE_VIEW_FILE);
  }

  private async load(): Promise<void> {
    // Re-read on each access so a record created by another store instance (attention,
    // notifier, request route) is visible without a daemon restart.
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as { requests?: unknown };
      if (raw && typeof raw.requests === "object" && !Array.isArray(raw.requests)) {
        const next = new Map<string, RemoteViewRecord>();
        for (const [id, value] of Object.entries(raw.requests as Record<string, unknown>)) {
          const record = parseRecord(id, value);
          if (record) next.set(id, record);
        }
        this.records = next;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private save(): Promise<void> {
    const records = Object.fromEntries(
      [...this.records.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
    const text = JSON.stringify({ version: 1, requests: records }, null, 2) + "\n";
    this.writing = this.writing
      .then(() => mkdir(this.directory, { recursive: true, mode: 0o700 }))
      .then(async () => {
        const temporary = `${this.path}.${process.pid}.tmp`;
        await writeFile(temporary, text, { mode: 0o600 });
        await rename(temporary, this.path);
      })
      .catch(() => undefined);
    return this.writing as Promise<void>;
  }

  private activeForEntry(entryId: string, at: number): RemoteViewRecord | undefined {
    for (const existing of this.records.values()) {
      if (existing.entryId === entryId && Date.parse(existing.expiresAt) > at) return existing;
    }
    return undefined;
  }

  private resolveExpiry(at: Date, ttlSeconds: number, explicitExpiry?: Date): Date {
    if (explicitExpiry) {
      if (!Number.isFinite(explicitExpiry.getTime()) || explicitExpiry.getTime() <= at.getTime())
        throw new RemoteViewStoreError("invalid", "remote view expiry is invalid.");
      return explicitExpiry;
    }
    const ttl = Math.min(
      REMOTE_SESSION_MAX_TTL_SECONDS,
      Math.max(REMOTE_SESSION_MIN_TTL_SECONDS, Math.floor(ttlSeconds)),
    );
    return new Date(at.getTime() + ttl * 1000);
  }

  /** Creates a redacted record for an attention entry, deduping on the entry id. */
  async create(
    entry: AttentionEntry,
    requestId: string,
    at: Date = new Date(this.now()),
    ttlSeconds = REMOTE_SESSION_DEFAULT_TTL_SECONDS,
    explicitExpiry?: Date,
  ): Promise<RemoteViewRecord> {
    if (!REMOTE_REQUEST_ID.test(requestId))
      throw new RemoteViewStoreError("invalid", "remote view request id is invalid.");
    await this.load();
    this.prune(at.getTime());
    const existing = this.activeForEntry(entry.id, at.getTime());
    if (existing) return existing;
    const record = buildRecord(
      entry,
      requestId,
      at,
      this.resolveExpiry(at, ttlSeconds, explicitExpiry),
    );
    this.records.set(requestId, record);
    if (this.records.size > MAX_RECORDS) this.prune(at.getTime(), MAX_RECORDS);
    await this.save();
    return record;
  }

  /** The redacted preview shown after a GET; no token, no secret fields. */
  async preview(requestId: string, at: Date = new Date(this.now())): Promise<RemoteViewPreview> {
    const record = await this.record(requestId, at);
    return toPreview(record);
  }

  /** The full record (internal: exact profile/tab/expected state) for the interactive bridge. */
  async lookup(requestId: string, at: Date = new Date(this.now())): Promise<RemoteViewRecord> {
    return { ...(await this.record(requestId, at)) };
  }

  /** POST exchange: marks the request and returns the record (caller signs a viewer session). */
  async exchange(
    requestId: string,
    action: "open" | "dismiss",
    at: Date = new Date(this.now()),
  ): Promise<RemoteViewRecord> {
    if (action !== "open" && action !== "dismiss")
      throw new RemoteViewStoreError("invalid", "action must be open or dismiss.");
    const record = await this.record(requestId, at);
    if (record.status === "dismissed")
      throw new RemoteViewStoreError("dismissed", "this request was dismissed.");
    if (action === "open" && record.status === "opened")
      throw new RemoteViewStoreError("opened", "this request was already opened.");
    if (action === "dismiss" && record.status === "opened")
      throw new RemoteViewStoreError("invalid", "this request was already opened.");
    record.status = action === "dismiss" ? "dismissed" : "opened";
    await this.save();
    return record;
  }

  private async record(requestId: string, at: Date): Promise<RemoteViewRecord> {
    if (!REMOTE_REQUEST_ID.test(requestId))
      throw new RemoteViewStoreError("invalid", "remote view request id is invalid.");
    await this.load();
    const record = this.records.get(requestId);
    if (!record) throw new RemoteViewStoreError("not_found", "request not found.");
    if (Date.parse(record.expiresAt) <= at.getTime()) {
      record.status = "dismissed";
      await this.save();
      throw new RemoteViewStoreError("expired", "request has expired.");
    }
    return record;
  }

  private prune(at: number, keep = MAX_RECORDS): void {
    for (const [id, record] of this.records) {
      if (Date.parse(record.expiresAt) + RETENTION_MS <= at) this.records.delete(id);
    }
    if (this.records.size <= keep) return;
    const sorted = [...this.records.entries()].sort(
      ([, a], [, b]) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    for (const [id] of sorted.slice(keep)) this.records.delete(id);
  }
}

function recordText(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === "string" ? (value[key] as string) : undefined;
}

function validStatus(value: string | undefined): value is RemoteViewStatus {
  return value === "pending" || value === "opened" || value === "dismissed";
}

function textOr(value: Record<string, unknown>, key: string, fallback: string): string {
  return recordText(value, key) ?? fallback;
}

function recordBinding(entry: AttentionEntry): {
  profile: string;
  profileName?: string;
  host?: string;
  groupId?: number;
  groupTitle?: string;
} {
  return {
    profile: cleanText(entry.clientInstanceId, 100),
    ...(entry.profile ? { profileName: cleanText(entry.profile, 80) } : {}),
    ...(entry.host ? { host: cleanText(entry.host, 120) } : {}),
    ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
    ...(entry.groupTitle ? { groupTitle: cleanText(entry.groupTitle, 120) } : {}),
  };
}

function recordExpected(
  entry: AttentionEntry,
  url: string,
): {
  expectedUrl?: string;
  expectedOrigin?: string;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
} {
  const expectedUrl = entry.expected?.url ? safeUrl(entry.expected.url) : url;
  const expectedOrigin = entry.expected?.origin ?? originOf(entry.url);
  const expectedAccount = entry.expected?.account;
  const confirmation = entry.expected?.confirmation;
  const actionLabel = entry.actionLabel;
  return {
    ...(expectedUrl ? { expectedUrl } : {}),
    ...(expectedOrigin ? { expectedOrigin } : {}),
    ...(expectedAccount ? { expectedAccount: cleanText(expectedAccount, 200) } : {}),
    ...(confirmation ? { confirmation: cleanText(confirmation, 300) } : {}),
    ...(actionLabel ? { actionLabel: cleanText(actionLabel, 80) } : {}),
  };
}

function buildRecord(
  entry: AttentionEntry,
  requestId: string,
  at: Date,
  expires: Date,
): RemoteViewRecord {
  const url = safeUrl(entry.url);
  return {
    requestId,
    entryId: cleanText(entry.id, 80),
    kind: cleanText(entry.kind || "handoff", 40),
    site: siteOf(entry.url),
    title: cleanText(entry.routineTitle ?? entry.message, 120) || "Graft needs you",
    message: cleanText(entry.message, 500),
    url,
    since: cleanText(entry.since, 60),
    createdAt: at.toISOString(),
    expiresAt: expires.toISOString(),
    status: "pending",
    tabId: entry.tabId,
    ...recordBinding(entry),
    ...recordExpected(entry, url),
  };
}

function parseRecord(id: string, raw: unknown): RemoteViewRecord | undefined {
  const required = parseRequiredRecord(id, raw);
  if (!required) return undefined;
  return { ...required, ...parseOptionalRecordFields(raw as Record<string, unknown>) };
}

function parseRequiredRecord(
  id: string,
  raw: unknown,
):
  | Omit<
      RemoteViewRecord,
      | "profile"
      | "profileName"
      | "host"
      | "groupId"
      | "groupTitle"
      | "tabId"
      | "expectedUrl"
      | "expectedOrigin"
      | "expectedAccount"
      | "confirmation"
      | "actionLabel"
    >
  | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const requestId = recordText(value, "requestId");
  const entryId = recordText(value, "entryId");
  const createdAt = recordText(value, "createdAt");
  const expiresAt = recordText(value, "expiresAt");
  const status = recordText(value, "status");
  if (requestId !== id || !entryId || !createdAt || !expiresAt || !validStatus(status))
    return undefined;
  return {
    requestId,
    entryId,
    kind: textOr(value, "kind", "handoff"),
    site: textOr(value, "site", ""),
    title: textOr(value, "title", "Graft needs you"),
    message: textOr(value, "message", ""),
    url: textOr(value, "url", ""),
    since: textOr(value, "since", ""),
    createdAt,
    expiresAt,
    status,
  };
}

const OPTIONAL_RECORD_TEXT = [
  "profileName",
  "host",
  "groupTitle",
  "expectedUrl",
  "expectedOrigin",
  "expectedAccount",
  "confirmation",
  "actionLabel",
] as const;

function optionalRecordTexts(value: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of OPTIONAL_RECORD_TEXT) {
    const text = recordText(value, key);
    if (text) fields[key] = text;
  }
  return fields;
}

function parseOptionalRecordFields(value: Record<string, unknown>): {
  profile: string;
  profileName?: string;
  host?: string;
  groupId?: number;
  groupTitle?: string;
  tabId: number;
  expectedUrl?: string;
  expectedOrigin?: string;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
} {
  const texts = optionalRecordTexts(value);
  const groupId =
    typeof value.groupId === "number" && Number.isSafeInteger(value.groupId) && value.groupId >= 0
      ? value.groupId
      : undefined;
  const tabId =
    typeof value.tabId === "number" && Number.isSafeInteger(value.tabId) ? value.tabId : 0;
  return {
    profile: textOr(value, "profile", ""),
    ...texts,
    ...(groupId !== undefined ? { groupId } : {}),
    tabId,
  };
}
