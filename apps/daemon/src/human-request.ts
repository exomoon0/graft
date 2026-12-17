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

export function humanRequestFromEntry(
  entry: AttentionEntry,
  state: HumanRequestState = "waiting",
  at: string = entry.since,
): HumanRequest {
  const url = safeUrl(entry.url);
  const origin = originOf(entry.url);
  const expected = {
    ...(url ? { url } : {}),
    ...(origin ? { origin } : {}),
    ...(entry.expected?.account
      ? { account: scrubSecretText(entry.expected.account).slice(0, 200) }
      : {}),
  };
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
    profile: {
      id: entry.clientInstanceId,
      ...(entry.profile ? { name: entry.profile.slice(0, 80) } : {}),
    },
    ...(Object.keys(expected).length ? { expected } : {}),
    ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
    previewPath: `/remote-view/requests/${entry.id}`,
  });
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
  expectedUrl?: string;
  expectedOrigin?: string;
  status: "pending" | "opened" | "dismissed";
  expiresAt: string;
}): HumanRequest {
  const state: HumanRequestState =
    record.status === "opened" ? "opened" : record.status === "dismissed" ? "cancelled" : "waiting";
  const expected = {
    ...(record.expectedUrl ? { url: record.expectedUrl } : {}),
    ...(record.expectedOrigin ? { origin: record.expectedOrigin } : {}),
  };
  return HumanRequestSchema.parse(
    scrubSecrets({
      version: 1,
      id: record.requestId,
      state,
      kind: record.kind,
      message: record.message,
      site: record.site,
      url: record.url,
      since: record.since,
      tabId: record.tabId,
      profile: { id: record.profile, ...(record.profileName ? { name: record.profileName } : {}) },
      ...(Object.keys(expected).length ? { expected } : {}),
      expiresAt: record.expiresAt,
      previewPath: `/remote-view/requests/${record.requestId}`,
    }),
  );
}
