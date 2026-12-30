// `{handoff: 'start'|'stop'|'list', ...}` over the authenticated core socket, and
// `{tabHandoff: 'start'|'stop'|'list', ...}` from browser.handoff() via a host handler.
import type { WebSocket } from "ws";
import type { HandoffHandle, TabHandoffHub } from "./tab-handoff.js";
import type { UnifiedAuthStart } from "./tab-handoff-unified.js";
import { parseHandoffPublicUrl } from "./handoff-public-url.js";
import { validateHandoffBind } from "./tab-handoff-bind.js";
import {
  HANDOFF_MAX_TTL_MS,
  HANDOFF_MIN_TTL_MS,
  HANDOFF_MAX_RECONNECT_GRACE_MS,
} from "./tab-handoff-config.js";
import { validateFocusSpec } from "./handoff-focus.js";

type RequestBody = Record<string, unknown>;

const TAB_HANDOFF_START_KEYS = new Set([
  "tabHandoff",
  "tabId",
  "browser",
  "bind",
  "publicUrl",
  "ttlSeconds",
  "reconnectGraceSeconds",
  "focus",
  "ownerId",
]);

const TAB_HANDOFF_AUTH_KEYS = new Set([
  "tabHandoff",
  "kind",
  "site",
  "account",
  "tabId",
  "tab",
  "browser",
  "sourceProfile",
  "bind",
  "publicUrl",
  "ttlSeconds",
  "reconnectGraceSeconds",
]);

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(`INVALID_INPUT: browser.handoff ${name} must be a non-empty string`);
  return value.trim();
}

function strictTtl(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("INVALID_INPUT: browser.handoff ttlSeconds must be a finite number");
  const ms = Math.round(value * 1000);
  if (ms < HANDOFF_MIN_TTL_MS || ms > HANDOFF_MAX_TTL_MS)
    throw new Error(
      `INVALID_INPUT: browser.handoff ttlSeconds must be between ${HANDOFF_MIN_TTL_MS / 1000} and ${HANDOFF_MAX_TTL_MS / 1000} seconds`,
    );
  return value;
}

function strictGrace(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(
      "INVALID_INPUT: browser.handoff reconnectGraceSeconds must be a non-negative number",
    );
  if (value * 1000 > HANDOFF_MAX_RECONNECT_GRACE_MS)
    throw new Error(
      `INVALID_INPUT: browser.handoff reconnectGraceSeconds must be at most ${HANDOFF_MAX_RECONNECT_GRACE_MS / 1000} seconds`,
    );
  return value;
}

function strictPublicUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error(
      "HANDOFF_PUBLIC_URL_INVALID: browser.handoff publicUrl must be a non-empty URL",
    );
  const parsed = parseHandoffPublicUrl(value.trim());
  return parsed?.url;
}

function strictBind(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim())
    throw new Error("INVALID_INPUT: browser.handoff bind must be a non-empty address");
  validateHandoffBind(value.trim());
  return value.trim();
}

function handoffMode(handle: HandoffHandle): "loopback" | "private" | "public-url" | "tunnel" {
  if (handle.tunnel) return "tunnel";
  if (handle.publicUrl) return "public-url";
  return handle.bind === "127.0.0.1" || handle.bind === "::1" || handle.bind === "localhost"
    ? "loopback"
    : "private";
}

/** Structured receipt for browser.handoff(); the URL carries the single-use token, nothing else does. */
export function handoffReceipt(handle: HandoffHandle): Record<string, unknown> {
  return {
    id: handle.id,
    url: handle.url,
    link: handle.url,
    expiresAt: handle.expiresAt,
    ttlSeconds: handle.ttlSeconds,
    bind: handle.bind,
    mode: handoffMode(handle),
    ...(handle.publicUrl ? { publicUrl: handle.publicUrl } : {}),
    ...(handle.tunnel ? { tunnel: handle.tunnel } : {}),
    ...(handle.tunnelError ? { tunnelError: handle.tunnelError } : {}),
    ...(handle.reconnectGraceMs !== undefined ? { reconnectGraceMs: handle.reconnectGraceMs } : {}),
    ...(handle.focused ? { focused: true } : {}),
    ...(handle.inputScope ? { inputScope: handle.inputScope } : {}),
    ...(handle.autoCloseMs !== undefined ? { autoCloseMs: handle.autoCloseMs } : {}),
    ...(handle.revokePath ? { revokePath: handle.revokePath } : {}),
    verificationRequired: true,
    approved: false,
    tab: { tabId: handle.tabId, title: handle.title, target: handle.target },
  };
}

function requiredAuthText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`INVALID_INPUT: browser.handoff ${name} must be a non-empty string`);
  return value.trim();
}

function optionalAuthString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredAuthText(value, name);
}

function optionalTabId(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`INVALID_INPUT: browser.handoff ${name} must be a non-negative tab id`);
  return value;
}

function authOptionsFrom(request: RequestBody, keys: ReadonlySet<string>): UnifiedAuthStart {
  const extra = Object.keys(request).find((key) => !keys.has(key));
  if (extra) throw new Error(`INVALID_INPUT: browser.handoff does not accept option ${extra}`);
  const tabId = optionalTabId(request.tabId ?? request.tab, "tabId");
  const browser = optionalAuthString(request.browser, "browser");
  const sourceProfile = optionalAuthString(request.sourceProfile, "sourceProfile");
  const bind = strictBind(request.bind);
  const publicUrl = strictPublicUrl(request.publicUrl);
  const ttlSeconds = strictTtl(request.ttlSeconds);
  const reconnectGraceSeconds = strictGrace(request.reconnectGraceSeconds);
  return {
    kind: "auth",
    site: requiredAuthText(request.site, "site"),
    account: requiredAuthText(request.account, "account"),
    ...(tabId !== undefined ? { tabId } : {}),
    ...(browser ? { browser } : {}),
    ...(sourceProfile ? { sourceProfile } : {}),
    ...(bind ? { bind } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(reconnectGraceSeconds !== undefined ? { reconnectGraceSeconds } : {}),
  };
}

function tabStartOptions(request: RequestBody, tabId: number) {
  const browser = optionalString(request.browser, "browser");
  const bind = strictBind(request.bind);
  const publicUrl = strictPublicUrl(request.publicUrl);
  const ttlSeconds = strictTtl(request.ttlSeconds);
  const reconnectGraceSeconds = strictGrace(request.reconnectGraceSeconds);
  const focus = validateFocusSpec(request.focus);
  const ownerId = optionalString(request.ownerId, "ownerId");
  return {
    tabId,
    ...(browser ? { browser } : {}),
    ...(bind ? { bind } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(reconnectGraceSeconds !== undefined ? { reconnectGraceSeconds } : {}),
    ...(focus ? { focus } : {}),
    ...(ownerId ? { ownerId } : {}),
  };
}

async function startTabHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  if (request.kind === "auth")
    return hub.startAuth(authOptionsFrom(request, TAB_HANDOFF_AUTH_KEYS));
  if (request.kind !== undefined)
    throw new Error("INVALID_INPUT: browser.handoff kind must be auth when provided");
  const extra = Object.keys(request).find((key) => !TAB_HANDOFF_START_KEYS.has(key));
  if (extra) throw new Error(`INVALID_INPUT: browser.handoff does not accept option ${extra}`);
  const tabId = request.tabId;
  if (typeof tabId !== "number" || !Number.isSafeInteger(tabId) || tabId < 0)
    throw new Error("INVALID_INPUT: browser.handoff needs a non-negative tab id");
  return handoffReceipt(await hub.start(tabStartOptions(request, tabId)));
}

/** `{tabHandoff: 'start'|'stop'|'cancel'|'revoke'|'outcome'|'list', ...}` from browser.handoff() in any host handler. */
export async function tabHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const action = request.tabHandoff;
  if (action === "start") return startTabHandoffCall(request, hub);
  if (action === "stop") {
    const id = optionalString(request.id, "id");
    if (!id) throw new Error("INVALID_INPUT: browser.handoff.stop needs an id");
    const ownerId = optionalString(request.ownerId, "ownerId");
    return { id, stopped: hub.stop(id, ownerId) };
  }
  if (action === "cancel") {
    const id = optionalString(request.id, "id");
    if (!id) throw new Error("INVALID_INPUT: browser.handoff.cancel needs an id");
    const ownerId = optionalString(request.ownerId, "ownerId");
    return { ...hub.cancel(id, ownerId), verificationRequired: true, approved: false };
  }
  if (action === "revoke") {
    const id = optionalString(request.id, "id");
    if (!id) throw new Error("INVALID_INPUT: browser.handoff.revoke needs an id");
    const ownerId = optionalString(request.ownerId, "ownerId");
    return { ...hub.revoke(id, ownerId), verificationRequired: true, approved: false };
  }
  if (action === "outcome") {
    const id = optionalString(request.id, "id");
    if (!id) throw new Error("INVALID_INPUT: browser.handoff.outcome needs an id");
    const ownerId = optionalString(request.ownerId, "ownerId");
    return hub.getOutcome(id, ownerId) ?? null;
  }
  if (action === "list") return hub.list();
  throw new Error(
    `UNSUPPORTED: tabHandoff.${String(action)}; use start, stop, cancel, revoke, outcome or list`,
  );
}

export function handleCoreHandoff(
  socket: WebSocket,
  candidate: unknown,
  hub: TabHandoffHub,
): boolean {
  const request = candidate as RequestBody | null;
  if (request?.kind !== "core.handoff" || typeof request.requestId !== "string") return false;
  if (typeof request.handoff !== "string") return false;
  const requestId = request.requestId;
  const send = (body: RequestBody) =>
    socket.send(JSON.stringify({ kind: "core.handoff.result", requestId, ...body }));
  void runHandoffCall(request, hub).then(
    (result) => send({ result }),
    (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
}

function coreAuthOptions(request: RequestBody): UnifiedAuthStart {
  const rest: RequestBody = { ...request };
  delete rest.kind;
  delete rest.handoff;
  delete rest.requestId;
  return authOptionsFrom(rest, TAB_HANDOFF_AUTH_KEYS);
}

function isCoreAuthRequest(request: RequestBody): boolean {
  return (
    request.handoffKind === "auth" ||
    request.kind === "auth" ||
    (request.site !== undefined && request.account !== undefined)
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function coreHandoffStartOptions(request: RequestBody) {
  const browser = nonEmptyString(request.browser);
  const bind = nonEmptyString(request.bind);
  const publicUrl = nonEmptyString(request.publicUrl);
  const ownerId = nonEmptyString(request.ownerId);
  const focus = validateFocusSpec(request.focus);
  return {
    ...(browser ? { browser } : {}),
    ...(typeof request.ttlSeconds === "number" ? { ttlSeconds: request.ttlSeconds } : {}),
    ...(bind ? { bind } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(typeof request.reconnectGraceSeconds === "number"
      ? { reconnectGraceSeconds: request.reconnectGraceSeconds }
      : {}),
    ...(request.tunnel === true ? { tunnel: true } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(focus ? { focus } : {}),
  };
}

async function startHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  if (isCoreAuthRequest(request)) return hub.startAuth(coreAuthOptions(request));
  const tabId = Number(request.tabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("Usage: graft handoff <tabId>");
  return hub.start({ tabId, ...coreHandoffStartOptions(request) });
}

const CORE_UNVERIFIED = { verificationRequired: true, approved: false } as const;

function runTerminalCoreAction(
  action: "stop" | "cancel" | "revoke",
  id: string,
  ownerId: string | undefined,
  hub: TabHandoffHub,
): Record<string, unknown> {
  if (action === "stop") return { id, stopped: hub.stop(id, ownerId) };
  if (action === "cancel") return { ...hub.cancel(id, ownerId), ...CORE_UNVERIFIED };
  return { ...hub.revoke(id, ownerId), ...CORE_UNVERIFIED };
}

async function runHandoffCall(request: RequestBody, hub: TabHandoffHub): Promise<unknown> {
  const action = request.handoff as string;
  if (action === "start") return startHandoffCall(request, hub);
  if (action === "list") return hub.list();
  const id = String(request.id ?? "");
  if (action === "outcome") return hub.getOutcome(id, nonEmptyString(request.ownerId)) ?? null;
  if (action === "stop" || action === "cancel" || action === "revoke")
    return runTerminalCoreAction(action, id, nonEmptyString(request.ownerId), hub);
  throw new Error(
    `UNSUPPORTED: handoff.${action}; use start, stop, cancel, revoke, outcome or list`,
  );
}
