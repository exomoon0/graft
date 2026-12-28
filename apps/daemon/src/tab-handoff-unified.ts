// Unified auth hand-off relay: one single-use link served by the existing hand-off HTTP server,
// showing one card with two choices. The first committed choice spends the link token; a
// blocked pre-export account mismatch keeps it unspent so the person can switch Chrome accounts
// and click Approve again on the same card.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HandoffPublicBase } from "./handoff-public-url.js";
import { hostMatchesPublicBase, parseHandoffPublicUrl } from "./handoff-public-url.js";
import {
  handoffViewerCookiePath,
  handoffViewerCookies,
  handoffViewerSetCookie,
  safeEqualCookie,
} from "./handoff-cookies.js";
import { validateHandoffBind } from "./tab-handoff-bind.js";
import { clampReconnectGraceSeconds, clampTtl } from "./tab-handoff-config.js";
import { serverBase } from "./tab-handoff-handle.js";
import { sendJson } from "./tab-handoff-http.js";
import type { HandoffTicket, HandoffTokenStore } from "./tab-handoff-state.js";
import type { HandoffSummary, UnifiedRelaySession } from "./tab-handoff-types.js";
import { unifiedHandoffHtml, unifiedHandoffStatusHtml } from "./unified-handoff-html.js";
import type {
  UnifiedHandoffBridge,
  UnifiedHandoffCardState,
  UnifiedHandoffChoice,
} from "./unified-handoff-types.js";

export type { UnifiedHandoffBridge } from "./unified-handoff-types.js";

export interface UnifiedAuthStart {
  kind: "auth";
  site: string;
  account: string;
  tabId?: number;
  browser?: string;
  sourceProfile?: string;
  bind?: string;
  publicUrl?: string;
  ttlSeconds?: number;
  reconnectGraceSeconds?: number;
}

export interface UnifiedRelayHost {
  now(): number;
  tokens: HandoffTokenStore;
  defaultBind(): string | undefined;
  publicUrl(): HandoffPublicBase | undefined;
  rememberPublicBase(base: HandoffPublicBase | undefined): void;
  ensureServer(listen: string): Promise<{ bind: string; port: number }>;
  hostAllowed(req: IncomingMessage): boolean;
  prefixes(): string[];
  reconnectGraceMs(): number;
}

const MAX_ACTION_BODY = 64 * 1024;

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`INVALID_INPUT: browser.handoff ${label} must be a non-empty string`);
  return value.trim();
}

function modeFor(bind: string, publicUrl: HandoffPublicBase | undefined): string {
  if (publicUrl) return "public-url";
  return bind === "127.0.0.1" || bind === "::1" || bind === "localhost" ? "loopback" : "private";
}

function baseUrl(
  server: { port: number },
  bind: string,
  publicUrl: HandoffPublicBase | undefined,
): string {
  return publicUrl ? publicUrl.url : serverBase(server, bind);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ACTION_BODY) {
        reject(new Error("HANDOFF_BODY_TOO_LARGE: action body is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!size) return resolve({});
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (value && typeof value === "object" && !Array.isArray(value))
          return resolve(value as Record<string, unknown>);
      } catch {
        // Reported below without echoing the body.
      }
      reject(new Error("INVALID_INPUT: action body must be a JSON object"));
    });
    req.on("error", () => reject(new Error("INVALID_INPUT: action body could not be read")));
  });
}

function secureRequest(req: IncomingMessage, publicUrl: string | undefined): boolean {
  if (String(req.headers["x-forwarded-proto"] ?? "").toLowerCase() === "https") return true;
  if (publicUrl) {
    try {
      const base = parseHandoffPublicUrl(publicUrl);
      if (base?.protocol === "https:") {
        const host = String(req.headers.host ?? "").toLowerCase();
        if (!host || hostMatchesPublicBase(host, base)) return true;
      }
    } catch {
      // Fall through.
    }
  }
  return false;
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.host.toLowerCase() === String(req.headers.host ?? "").toLowerCase();
  } catch {
    return false;
  }
}

function bridgeStartInput(
  requestId: string,
  expiresAt: number,
  site: string,
  account: string,
  bind: { display: string },
  publicUrl: HandoffPublicBase | undefined,
  options: UnifiedAuthStart,
): import("./unified-handoff-types.js").UnifiedHandoffStartInput {
  return {
    requestId,
    kind: "auth",
    site,
    account,
    expiresAt,
    ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
    ...(options.sourceProfile ? { sourceProfile: options.sourceProfile } : {}),
    bind: bind.display,
    ...(publicUrl ? { publicUrl: publicUrl.url } : {}),
    ...(options.reconnectGraceSeconds !== undefined
      ? { reconnectGraceSeconds: options.reconnectGraceSeconds }
      : {}),
  };
}

function actionRequestRefusal(
  req: IncomingMessage,
  host: UnifiedRelayHost,
): { status: number; error: string } | undefined {
  if (!host.hostAllowed(req)) return { status: 421, error: "wrong host" };
  if (req.headers["sec-fetch-site"] === "cross-site")
    return { status: 403, error: "cross-site request refused" };
  if (!originAllowed(req)) return { status: 403, error: "origin not allowed" };
  const type = String(req.headers["content-type"] ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (type !== "application/json") return { status: 415, error: "send application/json" };
  return undefined;
}

export class UnifiedHandoffRelay {
  private readonly sessions = new Map<string, UnifiedRelaySession>();

  constructor(
    private readonly handler: UnifiedHandoffBridge,
    private readonly host: UnifiedRelayHost,
  ) {}

  async start(options: UnifiedAuthStart): Promise<Record<string, unknown>> {
    const site = requiredText(options.site, "site");
    const account = requiredText(options.account, "account");
    const publicUrl = options.publicUrl
      ? parseHandoffPublicUrl(options.publicUrl)
      : this.host.publicUrl();
    this.host.rememberPublicBase(publicUrl);
    const bind = validateHandoffBind(options.bind ?? this.host.defaultBind());
    const ttlMs = clampTtl(options.ttlSeconds);
    const reconnectGraceMs =
      options.reconnectGraceSeconds !== undefined
        ? clampReconnectGraceSeconds(options.reconnectGraceSeconds)
        : this.host.reconnectGraceMs();
    const startedAt = this.host.now();
    const expiresAt = startedAt + ttlMs;
    const requestId = randomBytes(18).toString("base64url");
    const prepared = await this.handler.start(
      bridgeStartInput(requestId, expiresAt, site, account, bind, publicUrl, options),
    );
    let server: { bind: string; port: number };
    try {
      server = await this.host.ensureServer(bind.listen);
    } catch (error) {
      await Promise.resolve(this.handler.stop(requestId)).catch(() => undefined);
      throw error;
    }
    const ticket: HandoffTicket = this.host.tokens.issue(requestId, `unified:${requestId}`, ttlMs);
    const base = baseUrl(server, bind.display, publicUrl);
    const url = `${base}/handoff/${ticket.token}`;
    const session: UnifiedRelaySession = {
      requestId,
      token: ticket.token,
      url,
      site: prepared.site,
      account: prepared.account,
      title: `Sign in to ${prepared.site}`,
      destTabId: prepared.destTabId,
      destProfile: prepared.destProfile,
      startedAt,
      expiresAt,
      bind: bind.display,
      ...(publicUrl ? { publicUrl: publicUrl.url } : {}),
      viewerCookie: randomBytes(32).toString("base64url"),
      reconnectGraceMs,
      actionPending: false,
      actionTaken: false,
      ended: false,
    };
    this.sessions.set(requestId, session);
    return {
      id: requestId,
      requestId,
      kind: "auth",
      site: prepared.site,
      account: prepared.account,
      url,
      link: url,
      expiresAt,
      ttlSeconds: Math.max(0, Math.round((expiresAt - startedAt) / 1000)),
      bind: bind.display,
      mode: modeFor(bind.display, publicUrl),
      ...(publicUrl ? { publicUrl: publicUrl.url } : {}),
      reconnectGraceMs,
      choices: prepared.source.available ? ["use-active", "manual"] : ["manual"],
      source: prepared.source,
      message: prepared.message,
      tab: { tabId: prepared.destTabId, title: prepared.site },
    };
  }

  list(): HandoffSummary[] {
    return [...this.sessions.values()].map((session) => ({
      id: session.requestId,
      tabId: session.destTabId,
      title: session.title,
      url: session.url,
      state: session.actionTaken ? "live" : "awaiting-viewer",
      viewerConnected: false,
      startedAt: session.startedAt,
      expiresAt: session.expiresAt,
      kind: "auth",
      site: session.site,
      account: session.account,
    }));
  }

  stop(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.teardown(session);
    return true;
  }

  sweep(ended: string[]): void {
    for (const session of [...this.sessions.values()]) {
      if (session.ended || this.host.now() < session.expiresAt) continue;
      this.teardown(session);
      ended.push(session.requestId);
    }
  }

  async closeAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) this.teardown(session, false);
    await Promise.all(
      sessions.map((session) =>
        Promise.resolve(this.handler.stop(session.requestId)).catch(() => undefined),
      ),
    );
  }

  byToken(token: string): UnifiedRelaySession | undefined {
    for (const session of this.sessions.values()) {
      if (session.ended || session.token !== token) continue;
      if (this.host.now() >= session.expiresAt) {
        this.teardown(session);
        return undefined;
      }
      return session;
    }
    return undefined;
  }

  async renderPage(
    req: IncomingMessage,
    res: ServerResponse,
    session: UnifiedRelaySession,
  ): Promise<void> {
    let state: UnifiedHandoffCardState;
    try {
      state = await this.handler.state(session.requestId);
    } catch {
      res.writeHead(500, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end(
        unifiedHandoffStatusHtml({
          title: "Hand-off unavailable",
          heading: "This hand-off is unavailable",
          message: "Ask Graft for a new link.",
        }),
      );
      return;
    }
    const remaining = Math.max(1, Math.ceil((session.expiresAt - this.host.now()) / 1000));
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "set-cookie": handoffViewerSetCookie(
        session.viewerCookie,
        remaining,
        secureRequest(req, session.publicUrl),
        handoffViewerCookiePath(session.token, session.publicUrl),
      ),
    });
    res.end(unifiedHandoffHtml(state));
  }

  async handleAction(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    const refusal = actionRequestRefusal(req, this.host);
    if (refusal) return sendJson(res, refusal.status, { error: refusal.error });
    const gate = this.actionGate(req, token);
    if ("status" in gate) return sendJson(res, gate.status, { error: gate.error });
    const picked = await actionChoice(req);
    if ("error" in picked) return sendJson(res, 400, { error: picked.error });
    const outcome = await this.runChoice(gate.session, picked.choice);
    this.finishAction(req, res, gate, outcome);
  }

  private actionGate(
    req: IncomingMessage,
    token: string,
  ): { session: UnifiedRelaySession; unspent: boolean } | { status: number; error: string } {
    const session = this.byToken(token);
    if (!session) return { status: 410, error: "this hand-off link has expired or been used" };
    const cookies = handoffViewerCookies(req);
    const matches = cookies.some((cookie) => safeEqualCookie(session.viewerCookie, cookie));
    if (cookies.length && !matches)
      return { status: 403, error: "this hand-off belongs to another session" };
    if (session.actionTaken)
      return { status: 409, error: "this hand-off link has already been used" };
    if (session.actionPending) return { status: 409, error: "this hand-off is working" };
    const unspent = this.host.tokens.peek(token) !== undefined;
    if (!unspent && !matches)
      return { status: 410, error: "this hand-off link has already been opened" };
    return { session, unspent };
  }

  private async runChoice(
    session: UnifiedRelaySession,
    choice: UnifiedHandoffChoice,
  ): Promise<import("./unified-handoff-types.js").UnifiedHandoffActionOutcome> {
    session.actionPending = true;
    try {
      return await this.handler.choose(session.requestId, choice);
    } finally {
      session.actionPending = false;
    }
  }

  private finishAction(
    req: IncomingMessage,
    res: ServerResponse,
    gate: { session: UnifiedRelaySession; unspent: boolean },
    outcome: import("./unified-handoff-types.js").UnifiedHandoffActionOutcome,
  ): void {
    const { session, unspent } = gate;
    const committed = outcome.ok || outcome.state.status !== "awaiting";
    if (committed) {
      if (unspent) this.host.tokens.consume(session.token);
      session.actionTaken = true;
    }
    const remaining = Math.max(1, Math.ceil((session.expiresAt - this.host.now()) / 1000));
    res.setHeader(
      "set-cookie",
      handoffViewerSetCookie(
        session.viewerCookie,
        remaining,
        secureRequest(req, session.publicUrl),
        handoffViewerCookiePath(session.token, session.publicUrl),
      ),
    );
    sendJson(res, 200, {
      ok: outcome.ok,
      state: outcome.state,
      ...(outcome.redirect ? { redirect: outcome.redirect } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }

  private teardown(session: UnifiedRelaySession, notify = true): void {
    if (session.ended) return;
    session.ended = true;
    this.host.tokens.revoke(session.token);
    this.host.tokens.revokeTarget(`unified:${session.requestId}`);
    this.sessions.delete(session.requestId);
    if (notify) void Promise.resolve(this.handler.stop(session.requestId)).catch(() => undefined);
  }
}

async function actionChoice(
  req: IncomingMessage,
): Promise<{ choice: UnifiedHandoffChoice } | { error: string }> {
  let body: Record<string, unknown>;
  try {
    body = await readBody(req);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const choice = choiceOf(body.action);
  return choice ? { choice } : { error: 'Expected JSON {action: "use-active"|"manual"}' };
}

function choiceOf(raw: unknown): UnifiedHandoffChoice | undefined {
  if (raw === "use-active" || raw === "approve") return "use-active";
  if (raw === "manual") return "manual";
  return undefined;
}

export function createUnifiedRelay(
  handler: UnifiedHandoffBridge,
  host: UnifiedRelayHost,
): UnifiedHandoffRelay {
  return new UnifiedHandoffRelay(handler, host);
}
