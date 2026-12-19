import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  liveGroupRefFromRequest,
  liveTabRefFromRequest,
  scrubSecrets,
  type CheckoutOrder,
  type HumanRequest,
  type LiveTabGroupRef,
  type LiveTabRef,
} from "@graft/protocol";
import type { AttentionEntry } from "./attention-queue.js";
import { humanRequestFromEntry } from "./human-request.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import { approvalsHtml } from "./approvals-html.js";
import {
  approveCarryoverProposal,
  pendingCarryoverProposal,
  revokeCarryoverAuthority,
  type PendingCarryoverProposal,
} from "./carryover-grants.js";
import { loopbackHosts, loopbackRefusal } from "./loopback-guard.js";
import { HttpError, readJsonBody, sameToken, sendJson } from "./http-util.js";

// The approvals inbox: a loopback page listing every tab paused on the user. Rows are derived
// from the daemon's existing waiting queue (AttentionQueue entries fed by each browser's pending
// hand-offs) — no parallel state. Approve and Cancel answer through the same runtime resolve
// the CLI uses (`graft attention resolve`), which sends the answer to the tab's browser and ends
// the queue entry. Hand Back leaves the entry waiting and only brings its tab forward on the
// user's explicit click; when a live tab viewer relay is wired it supplies a viewer link per
// row instead, and the focus fallback is unused.

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TICK_MS = 1_000;

function displayHost(bind: string): string {
  return bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
}

/** The Host header values the inbox answers to for one listener address and port. */
export function approvalHostsFor(bind: string, port: number): Set<string> {
  if (bind === "127.0.0.1" || bind === "::1") return loopbackHosts(port);
  return new Set([`${displayHost(bind)}:${port}`.toLowerCase()]);
}

export interface ApprovalRow {
  id: string;
  site: string;
  url: string;
  message: string;
  kind: string;
  kindLabel: string;
  since: string;
  elapsedMs: number;
  tabId: number;
  chatId?: string;
  routineTitle?: string;
  viewerUrl?: string;
  /** Structured checkout summary, when the approval request carried one. */
  order?: CheckoutOrder;
  /** Set when this request's order total differs from a previously approved total. */
  previousTotal?: string;
  /** The profile the paused tab belongs to (id is clientInstanceId; name when known). */
  profile: string;
  /** The one stable request id shared with remote-view, MCP and CLI. */
  requestId: string;
  /** The typed cross-device request emitted by approvals and NDJSON. */
  request: HumanRequest;
  /** Live tab reference on the owning host (host + profile + tab id/group), when known. */
  liveTab?: LiveTabRef;
  /** Live tab group reference on the owning host, when the tab belongs to a group. */
  liveGroup?: LiveTabGroupRef;
  /** Pending carryover proposal awaiting explicit human approval in /approvals. */
  carryover?: PendingCarryoverProposal;
}

/** A live tab viewer relay, when one is available; absent means the focus-local-tab fallback. */
export interface ApprovalsViewer {
  viewerUrlFor(entry: AttentionEntry): string | undefined;
}

export interface ApprovalsDeps {
  /** The existing waiting runtime: queue rows in, resolve answers out. Nothing new is stored. */
  waiting: Pick<AttentionRuntime, "queue" | "resolve" | "sync">;
  /** Daemon data directory: pending carryover proposals and minted grants live here. */
  directory?: string;
  /** Brings a waiting entry's tab forward; only ever called from the takeover/open actions. */
  focus?: (entry: AttentionEntry) => boolean;
  viewer?: ApprovalsViewer;
  /** Releases a durable human lease for this request (human returns control to the agent). */
  releaseLease?: (
    requestId: string,
    options?: { reconciled?: "human-confirmed" },
  ) => Promise<{ released: boolean; detail?: string }>;
  /** This daemon's owning host name; a request bound to another host fails closed. */
  hostName?: string;
  now?: () => number;
  port?: number;
  /** Listener address: loopback by default; a tailnet address when the operator opted in. */
  bind?: string;
  /** The inbox page URL (with its token fragment), when the inbox server is running. */
  approvalsUrl?: string;
}

/** Canonical request actions; legacy cancel/focus are deprecated aliases. */
export type ApprovalAction =
  "open" | "takeover" | "handback" | "approve" | "approve-carryover" | "deny" | "check";
export interface ApprovalActionOutcome {
  ok: true;
  action: ApprovalAction;
  resolved?: boolean;
  answer?: "done" | "cancelled";
  focused?: boolean;
  viewerUrl?: string;
  liveTab?: LiveTabRef;
  liveGroup?: LiveTabGroupRef;
  humanControl?: boolean;
  released?: boolean;
  carryoverApproved?: boolean;
  carryoverExpiresAt?: number;
  detail?: string;
  entry?: ApprovalRow;
  deprecated?: string;
}

export interface ApprovalsServer {
  /** The page link: carries the access token in its fragment (`#token=`). */
  url: string;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const KIND_LABELS: Record<string, string> = {
  auth: "Sign-in",
  captcha: "Human check",
  "cliff-edge": "Your go-ahead",
  handoff: "Hand-off",
};

function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function carryoverField(
  entry: AttentionEntry,
  nowMs: number,
  directory: string | undefined,
): { carryover?: PendingCarryoverProposal } {
  if (!directory) return {};
  const proposal = pendingCarryoverProposal(directory, entry.id, nowMs);
  return proposal ? { carryover: proposal } : {};
}

/** One queue entry as one inbox row: site from its page address, elapsed from when it paused. */
export function approvalRow(
  entry: AttentionEntry,
  nowMs: number,
  viewer?: ApprovalsViewer,
  directory?: string,
): ApprovalRow {
  const viewerUrl = viewer?.viewerUrlFor(entry);
  const request = entry.request ?? humanRequestFromEntry(entry);
  const liveTab = liveTabRefFromRequest(request);
  const liveGroup = liveGroupRefFromRequest(request, liveTab ? [liveTab] : []);
  return {
    id: entry.id,
    requestId: entry.id,
    profile: entry.clientInstanceId,
    request,
    ...(liveTab ? { liveTab } : {}),
    ...(liveGroup ? { liveGroup } : {}),
    site: siteOf(entry.url),
    url: scrubSecrets(entry.url),
    message: scrubSecrets(entry.message),
    kind: entry.kind,
    kindLabel: KIND_LABELS[entry.kind] ?? "Hand-off",
    since: entry.since,
    elapsedMs: Math.max(0, nowMs - Date.parse(entry.since)),
    tabId: entry.tabId,
    ...(entry.chatId ? { chatId: entry.chatId } : {}),
    ...(entry.routineTitle ? { routineTitle: entry.routineTitle } : {}),
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(entry.order ? { order: scrubSecrets(entry.order) as CheckoutOrder } : {}),
    ...(entry.previousTotal ? { previousTotal: scrubSecrets(entry.previousTotal) } : {}),
    ...carryoverField(entry, nowMs, directory),
  };
}

export function approvalRows(
  entries: readonly AttentionEntry[],
  nowMs: number,
  viewer?: ApprovalsViewer,
  directory?: string,
): ApprovalRow[] {
  return entries.map((entry) => approvalRow(entry, nowMs, viewer, directory));
}

function tokenOf(request: IncomingMessage, query?: URLSearchParams): string {
  const header = request.headers["x-graft-approvals-token"];
  if (typeof header === "string" && header) return header;
  const authorization = request.headers.authorization ?? "";
  if (authorization.startsWith("Bearer ")) return authorization.slice(7).trim();
  return query?.get("t") ?? query?.get("token") ?? "";
}

/** Same-origin pages (loopback or the configured tailnet host) may post actions. */
function originAllowed(origin: string | undefined, request: IncomingMessage): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.host.toLowerCase() === String(request.headers.host ?? "").toLowerCase()) return true;
    return parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname);
  } catch {
    return false;
  }
}

function sendHtml(response: ServerResponse, html: string): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  response.end(html);
}

interface Ctx {
  deps: ApprovalsDeps;
  token: string;
  now: () => number;
  clients: Set<ServerResponse>;
  hosts: Set<string>;
  signature: string;
}

type Snapshot = { entries: ApprovalRow[]; count: number; now: number };

function snapshot(ctx: Ctx): Snapshot {
  ctx.deps.waiting.sync();
  const at = ctx.now();
  const entries = approvalRows(
    ctx.deps.waiting.queue.list(),
    at,
    ctx.deps.viewer,
    ctx.deps.directory,
  );
  return { entries, count: entries.length, now: at };
}

function signatureOf(ctx: Ctx): string {
  return ctx.deps.waiting.queue
    .list()
    .map((entry) => entry.id)
    .join(",");
}

function broadcast(ctx: Ctx): void {
  const body = snapshot(ctx);
  ctx.signature = body.entries.map((entry) => entry.id).join(",");
  const chunk = `event: snapshot\ndata: ${JSON.stringify(body)}\n\n`;
  for (const client of ctx.clients) client.write(chunk);
}

function serveEvents(ctx: Ctx, request: IncomingMessage, response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  response.write(`event: snapshot\ndata: ${JSON.stringify(snapshot(ctx))}\n\n`);
  ctx.clients.add(response);
  request.on("close", () => ctx.clients.delete(response));
}

function assertHandbackHost(entry: AttentionEntry, hostName: string | undefined): void {
  if (!entry.host || !hostName || entry.host === hostName) return;
  throw new HttpError(
    409,
    `HOST_MISMATCH: request belongs to host ${entry.host}, not ${hostName}; ` +
      "continue it on its owning host.",
  );
}

function handbackRefs(request: HumanRequest): {
  liveTab?: LiveTabRef;
  liveGroup?: LiveTabGroupRef;
} {
  const liveTab = liveTabRefFromRequest(request);
  const liveGroup = liveGroupRefFromRequest(request, liveTab ? [liveTab] : []);
  return {
    ...(liveTab ? { liveTab } : {}),
    ...(liveGroup ? { liveGroup } : {}),
  };
}

function normalizeApprovalAction(raw: unknown): { action: ApprovalAction; deprecated?: string } {
  if (raw === "cancel") return { action: "deny", deprecated: "cancel is deprecated; use deny" };
  if (raw === "focus")
    return { action: "takeover", deprecated: "focus is deprecated; use takeover" };
  if (
    raw === "open" ||
    raw === "takeover" ||
    raw === "handback" ||
    raw === "approve" ||
    raw === "approve-carryover" ||
    raw === "deny" ||
    raw === "check"
  )
    return { action: raw };
  throw new HttpError(
    400,
    "Expected JSON {id, action: open|takeover|handback|approve|approve-carryover|deny|check}",
  );
}

function waitingEntry(ctx: Ctx, id: string): AttentionEntry {
  ctx.deps.waiting.sync();
  const entry = ctx.deps.waiting.queue.get(id);
  if (!entry) throw new HttpError(404, `NOT_WAITING: nothing is waiting with id ${id}`);
  assertHandbackHost(entry, ctx.deps.hostName);
  return entry;
}

function openLiveTab(
  ctx: Ctx,
  entry: AttentionEntry,
  action: "open" | "takeover",
): ApprovalActionOutcome {
  const request = entry.request ?? humanRequestFromEntry(entry);
  const refs = handbackRefs(request);
  const viewerUrl = ctx.deps.viewer?.viewerUrlFor(entry);
  if (viewerUrl)
    return {
      ok: true,
      action,
      focused: false,
      viewerUrl,
      ...refs,
      ...(action === "takeover" ? { humanControl: true } : {}),
    };
  const focused = ctx.deps.focus?.(entry) ?? false;
  if (!focused)
    throw new HttpError(
      503,
      "BROWSER_OFFLINE: the request's browser profile is offline or its tab is gone; " +
        "reconnect it on the owning host before continuing.",
    );
  return {
    ok: true,
    action,
    focused,
    ...refs,
    ...(action === "takeover" ? { humanControl: true } : {}),
  };
}

async function handbackAction(ctx: Ctx, id: string): Promise<ApprovalActionOutcome> {
  waitingEntry(ctx, id);
  const released = (await ctx.deps.releaseLease?.(id)) ?? { released: false };
  return {
    ok: true,
    action: "handback",
    resolved: false,
    released: released.released,
    ...(released.detail ? { detail: released.detail } : {}),
  };
}

function resolveAction(ctx: Ctx, id: string, action: "approve" | "deny"): ApprovalActionOutcome {
  const answer = action === "approve" ? "done" : "cancelled";
  // Cancelling/denying or finishing manually revokes every pending carryover authority for
  // this request before the queue entry is released, so no later step can import.
  if (ctx.deps.directory) revokeCarryoverAuthority(ctx.deps.directory, id);
  if (!ctx.deps.waiting.resolve(id, answer))
    throw new HttpError(404, `NOT_WAITING: nothing is waiting with id ${id}`);
  // Approving an auth request is the human's own trusted confirmation: it also reconciles a
  // held lease for a site with no exact active-account marker. Page text never does this.
  if (action === "approve" && ctx.deps.releaseLease)
    void ctx.deps.releaseLease(id, { reconciled: "human-confirmed" }).catch(() => undefined);
  return { ok: true, action, resolved: true, answer };
}

function approveCarryoverAction(ctx: Ctx, id: string, nowMs?: number): ApprovalActionOutcome {
  waitingEntry(ctx, id);
  if (!ctx.deps.directory)
    throw new HttpError(
      503,
      "CARRYOVER_APPROVAL_UNAVAILABLE: this daemon has no data directory for carryover grants",
    );
  try {
    const approved = approveCarryoverProposal(ctx.deps.directory, id, nowMs ?? ctx.now());
    return {
      ok: true,
      action: "approve-carryover",
      resolved: false,
      carryoverApproved: true,
      carryoverExpiresAt: approved.payload.expiresAt,
    };
  } catch (error) {
    throw new HttpError(409, error instanceof Error ? error.message : String(error));
  }
}

export interface ApprovalActionOptions {
  /** Only the local human `/approvals` page may mint a carryover approval grant. */
  human?: boolean;
}

/** One canonical action over the waiting queue, shared by the inbox HTTP API and Core. */
export async function performApprovalAction(
  deps: ApprovalsDeps,
  id: string,
  rawAction: unknown,
  nowMs?: number,
  options: ApprovalActionOptions = {},
): Promise<ApprovalActionOutcome> {
  const normalized = normalizeApprovalAction(rawAction);
  if (!id) throw new HttpError(400, "An action needs a request id.");
  const ctx = actionContext(deps);
  const outcome = await actionOutcome(ctx, id, normalized.action, nowMs, options);
  return normalized.deprecated ? { ...outcome, deprecated: normalized.deprecated } : outcome;
}

function actionContext(deps: ApprovalsDeps): Ctx {
  return {
    deps,
    token: "",
    now: deps.now ?? Date.now,
    clients: new Set(),
    hosts: new Set(),
    signature: "",
  };
}

async function actionOutcome(
  ctx: Ctx,
  id: string,
  action: ApprovalAction,
  nowMs?: number,
  options: ApprovalActionOptions = {},
): Promise<ApprovalActionOutcome> {
  if (action === "check") {
    const entry = waitingEntry(ctx, id);
    return {
      ok: true,
      action,
      entry: approvalRow(entry, nowMs ?? ctx.now(), ctx.deps.viewer, ctx.deps.directory),
    };
  }
  if (action === "open" || action === "takeover")
    return openLiveTab(ctx, waitingEntry(ctx, id), action);
  if (action === "handback") return await handbackAction(ctx, id);
  if (action === "approve-carryover") {
    if (!options.human)
      throw new HttpError(
        403,
        "HUMAN_APPROVAL_REQUIRED: carryover approval can only be granted from the local /approvals page",
      );
    return approveCarryoverAction(ctx, id, nowMs);
  }
  return resolveAction(ctx, id, action);
}

async function serveAction(
  ctx: Ctx,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (!originAllowed(request.headers.origin, request))
    throw new HttpError(403, "Origin not allowed");
  const body = await readJsonBody(request);
  const id = typeof body.id === "string" ? body.id : "";
  const outcome = await performApprovalAction(ctx.deps, id, body.action, ctx.now(), {
    human: true,
  });
  if (outcome.resolved || outcome.carryoverApproved) broadcast(ctx);
  sendJson(response, 200, outcome);
}

function is(request: IncomingMessage, method: string, path: string, url: URL): boolean {
  return request.method === method && url.pathname === path;
}

async function route(ctx: Ctx, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  // Opening the inbox link from a terminal, chat or another page is a cross-site top-level
  // document navigation (the patches-server allowance, #202): the page itself loads, but
  // every API route below keeps the strict same-origin + token guard with no allowance.
  const isPageNavigation = request.method === "GET" && url.pathname === "/approvals";
  const refused = loopbackRefusal(request, ctx.hosts, {
    allowCrossSiteNavigation: isPageNavigation,
  });
  if (refused) throw new HttpError(refused.status === 421 ? 403 : refused.status, refused.error);
  if (is(request, "GET", "/approvals", url)) return sendHtml(response, approvalsHtml());
  if (!sameToken(tokenOf(request, url.searchParams), ctx.token))
    throw new HttpError(401, "Missing or wrong token");
  if (is(request, "GET", "/approvals/state", url)) return sendJson(response, 200, snapshot(ctx));
  if (is(request, "GET", "/approvals/events", url)) return serveEvents(ctx, request, response);
  if (is(request, "POST", "/approvals/action", url)) return serveAction(ctx, request, response);
  throw new HttpError(404, "Not found");
}

export async function startApprovalsServer(deps: ApprovalsDeps): Promise<ApprovalsServer> {
  const ctx: Ctx = {
    deps,
    token: randomBytes(24).toString("base64url"),
    now: deps.now ?? Date.now,
    clients: new Set(),
    hosts: new Set(),
    signature: "",
  };
  // The queue notifies only new entries; a one-second tick notices departures too, so the
  // page stays live over Server-Sent Events without the client polling.
  const tick = setInterval(() => {
    if (signatureOf(ctx) !== ctx.signature) broadcast(ctx);
  }, TICK_MS);
  tick.unref?.();
  const server = createServer((request, response) => {
    void route(ctx, request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.end();
      if (error instanceof HttpError)
        return sendJson(response, error.status, { error: error.message });
      sendJson(response, 500, {
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    });
  });
  const bind = deps.bind ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.port ?? 0, bind, () => {
      ctx.hosts = approvalHostsFor(bind, (server.address() as AddressInfo).port);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://${displayHost(bind)}:${port}`;
  return {
    url: `${origin}/approvals#token=${ctx.token}`,
    origin,
    port,
    token: ctx.token,
    close: async () => {
      clearInterval(tick);
      for (const client of ctx.clients) client.end();
      ctx.clients.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
