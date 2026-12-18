// Builders that turn a waiting tab (or a remote-view preview record) into the one typed
// HumanRequest shape emitted by attention, approvals NDJSON, MCP events and remote-view.
import {
  HumanRequestSchema,
  scrubSecretText,
  scrubSecrets,
  type HumanRequest,
  type HumanRequestState,
} from "@graft/protocol";
import type { AttentionEntry } from "./attention-queue.js";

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

function originOf(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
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

export function requestExpiry(entry: { expiresAt?: string }): string | undefined {
  return entry.expiresAt;
}

function expectedFields(entry: AttentionEntry, url: string): Record<string, unknown> {
  const origin = entry.expected?.origin ?? originOf(entry.url);
  const account = entry.expected?.account;
  const confirmation = entry.expected?.confirmation;
  const expected = {
    ...(url ? { url } : {}),
    ...(origin ? { origin } : {}),
    ...(account ? { account: scrubSecretText(account).slice(0, 200) } : {}),
    ...(confirmation ? { confirmation: scrubSecretText(confirmation).slice(0, 300) } : {}),
  };
  return Object.keys(expected).length ? { expected } : {};
}

function groupField(entry: AttentionEntry): { group?: { id: number; title?: string } } {
  if (entry.groupId === undefined) return {};
  return {
    group: {
      id: entry.groupId,
      ...(entry.groupTitle ? { title: scrubSecretText(entry.groupTitle).slice(0, 120) } : {}),
    },
  };
}

function hostField(entry: AttentionEntry): { host?: string } {
  return entry.host ? { host: scrubSecretText(entry.host).slice(0, 120) } : {};
}

function profileField(entry: AttentionEntry): { id: string; name?: string } {
  return {
    id: entry.clientInstanceId,
    ...(entry.profile ? { name: entry.profile.slice(0, 80) } : {}),
  };
}

export function humanRequestFromEntry(
  entry: AttentionEntry,
  state: HumanRequestState = "waiting",
  at: string = entry.since,
): HumanRequest {
  const url = safeUrl(entry.url);
  return HumanRequestSchema.parse({
    version: 1,
    id: entry.id,
    state,
    kind: entry.kind || "handoff",
    message: scrubSecretText(entry.message).replace(/\s+/g, " ").trim().slice(0, 500),
    site: siteOf(entry.url),
    url,
    since: entry.since || at,
    tabId: entry.tabId,
    profile: profileField(entry),
    ...hostField(entry),
    ...groupField(entry),
    ...expectedFields(entry, url),
    ...(entry.actionLabel ? { actionLabel: scrubSecretText(entry.actionLabel).slice(0, 80) } : {}),
    ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
    previewPath: `/remote-view/requests/${entry.id}`,
  });
}

function recordState(status: "pending" | "opened" | "dismissed"): HumanRequestState {
  if (status === "opened") return "opened";
  if (status === "dismissed") return "cancelled";
  return "waiting";
}

function recordExpectedFields(record: {
  expectedUrl?: string;
  expectedOrigin?: string;
  expectedAccount?: string;
  confirmation?: string;
}): Record<string, string> {
  const expected: Record<string, string> = {};
  if (record.expectedUrl) expected.url = record.expectedUrl;
  if (record.expectedOrigin) expected.origin = record.expectedOrigin;
  if (record.expectedAccount) expected.account = record.expectedAccount;
  if (record.confirmation) expected.confirmation = record.confirmation;
  return expected;
}

function recordGroupField(record: { groupId?: number; groupTitle?: string }): {
  group?: { id: number; title?: string };
} {
  if (record.groupId === undefined) return {};
  return {
    group: {
      id: record.groupId,
      ...(record.groupTitle ? { title: record.groupTitle } : {}),
    },
  };
}

export function humanRequestFromRecord(record: {
  requestId: string;
  kind: string;
  site: string;
  title: string;
  message: string;
  url: string;
  since: string;
  tabId: number;
  profile: string;
  profileName?: string;
  host?: string;
  groupId?: number;
  groupTitle?: string;
  expectedUrl?: string;
  expectedOrigin?: string;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
  status: "pending" | "opened" | "dismissed";
  expiresAt: string;
}): HumanRequest {
  const expected = recordExpectedFields(record);
  return HumanRequestSchema.parse(
    scrubSecrets({
      version: 1,
      id: record.requestId,
      state: recordState(record.status),
      kind: record.kind,
      message: record.message,
      site: record.site,
      url: record.url,
      since: record.since,
      tabId: record.tabId,
      profile: { id: record.profile, ...(record.profileName ? { name: record.profileName } : {}) },
      ...(record.host ? { host: record.host } : {}),
      ...recordGroupField(record),
      ...(Object.keys(expected).length ? { expected } : {}),
      ...(record.actionLabel ? { actionLabel: record.actionLabel } : {}),
      expiresAt: record.expiresAt,
      previewPath: `/remote-view/requests/${record.requestId}`,
    }),
  );
}
