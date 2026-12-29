import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol/version";
import { graftDataDirectory } from "@graft/location";
import WebSocket from "ws";
import { notRunningMessage, readStartFailure } from "./start-failure.js";
import { createHeartbeat, type Heartbeat } from "./session-recovery.js";

// One connection to the running Graft daemon through its local Core endpoint. The daemon writes
// the endpoint and a fresh token to core-connection.json in its data folder each time it starts.
type Json = Record<string, unknown>;

// A request the daemon does not recognise is dropped without a reply (for example a tool name
// added to a newer CLI than the daemon supports). Every wait is bounded and names the operation so
// an ignored request never hangs the CLI forever and the error says what to do about it.
const CONNECT_TIMEOUT_MS = 15_000;
function noReply(what: string): Error {
  return new Error(
    `Graft did not answer ${what}. It may be running an older version that ignores this request; update Graft and retry.`,
  );
}
export function dataDirectory(): string {
  return graftDataDirectory();
}

/** Optional overrides for connecting to a daemon other than the one named in core-connection.json. */
export interface CoreConnectionOptions {
  /** Daemon Core WebSocket endpoint (`ws://` or `wss://`). Default: core-connection.json. */
  endpoint?: string | undefined;
  /** Daemon token. Default: the token in core-connection.json. */
  token?: string | undefined;
  /**
   * Remote listener: the bearer token at the upgrade only authenticates the device; the daemon
   * sends a one-time `core.invite` token that the hello must use instead. Never the same token.
   */
  invite?: boolean | undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

async function readConnectionFile(): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(
      await readFile(join(dataDirectory(), "core-connection.json"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function pairProxyRows(parsed: unknown): unknown[] {
  if (!parsed || typeof parsed !== "object") return [];
  const rows = (parsed as { pairings?: unknown }).pairings;
  return Array.isArray(rows) ? (rows as unknown[]) : [];
}

function pairProxyPort(rows: unknown[], id: string): number | undefined {
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as { id?: unknown; port?: unknown };
    if (record.id === id && typeof record.port === "number" && Number.isSafeInteger(record.port))
      return record.port;
  }
  return undefined;
}

/** Resolves `pair://<pairing-id>` to the local encrypted pair-link Core proxy port. */
async function resolvePairProxy(endpoint: string): Promise<string> {
  const id = endpoint.replace(/^pair:\/\//i, "").split("/")[0] ?? "";
  if (!id) throw new Error("Graft connection failed: pair:// URL is missing its pairing id.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      await readFile(join(dataDirectory(), "pair-proxy.json"), "utf8"),
    ) as unknown;
  } catch {
    parsed = undefined;
  }
  const port = pairProxyPort(pairProxyRows(parsed), id);
  if (port !== undefined) return `ws://127.0.0.1:${port}/core/v1`;
  throw new Error(
    `PAIR_LINK_OFFLINE: no local pairing proxy is running for ${id}; is Graft running and paired?`,
  );
}

async function resolveEndpoint(endpoint: string): Promise<string> {
  if (/^pair:\/\//i.test(endpoint)) return resolvePairProxy(endpoint);
  if (!/^wss?:\/\//i.test(endpoint))
    throw new Error(
      `Graft connection failed: daemonUrl must be a ws:// or wss:// URL (or pair:// for a paired link), got ${endpoint}.`,
    );
  return endpoint;
}

async function resolveConnection(options: CoreConnectionOptions): Promise<{
  endpoint: string;
  token: string;
}> {
  const file = !options.endpoint || !options.token ? await readConnectionFile() : undefined;
  if (!file && !options.endpoint) throw new Error(notRunningMessage(await readStartFailure()));
  const endpoint = options.endpoint ?? textValue(file?.endpoint);
  const token = options.token ?? textValue(file?.token);
  if (!endpoint)
    throw new Error(
      "Graft connection failed: no daemon URL was given and core-connection.json has none.",
    );
  if (!token)
    throw new Error(
      "Graft connection failed: no daemon token was given and core-connection.json has none.",
    );
  return { endpoint: await resolveEndpoint(endpoint), token };
}

/**
 * A daemon that was just updated closes an old client with `UPDATE_REQUIRED:<version>`. Say what
 * the gap is and the exact step to reconnect, instead of leaving the user at a bare close code.
 */
export function connectionCloseMessage(code: number, reason: string): string {
  const daemon = /^UPDATE_REQUIRED:(\d+\.\d+)/.exec(reason)?.[1];
  if (daemon && code === 1008)
    return (
      `This Graft command speaks protocol ${SUPPORTED_PROTOCOL_VERSION.major}.${SUPPORTED_PROTOCOL_VERSION.minor}; the running daemon speaks ${daemon}. ` +
      "Update Graft so the command, the daemon and the extension are the same build, then reload the extension in chrome://extensions and retry the command."
    );
  if (reason === "UPDATE_REQUIRED")
    return (
      `This Graft command does not match the running daemon. ` +
      "Update Graft so the command, the daemon and the extension are the same build, then reload the extension in chrome://extensions and retry the command."
    );
  return `Graft closed the connection (${code} ${reason}).`;
}

/** The remote daemon answered and explicitly refused a tab handoff (nothing was opened). */
export class RemoteRefusalError extends Error {}

/** The remote outcome is uncertain (disconnect, pending receipt or ambiguous write): never replay blindly. */
export class RemoteOutcomeUnknownError extends RemoteRefusalError {
  constructor(
    message: string,
    readonly details: {
      actionReceipt?: unknown;
      lastVerifiedStep?: unknown;
      uncertain?: unknown;
    } = {},
  ) {
    super(message);
  }
}

export class GraftClient {
  private readonly waiting = new Map<string, (message: Json) => void>();
  private pinger: Heartbeat | undefined;
  /** Requests that fail at once when the daemon's socket drops, instead of waiting out a timer. */
  private readonly failers = new Map<string, (error: Error) => void>();

  private closed = false;

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      this.pinger?.noteActivity();
      this.receive(JSON.parse(String(raw)) as Json);
    });
    // A daemon that restarts or crashes mid-request closes the socket without answering: fail
    // every request still waiting now, so a command never sits silent until its own timer.
    socket.on("close", (code, reason) => {
      this.pinger?.stop();
      const error = new Error(connectionCloseMessage(code, String(reason)));
      for (const fail of [...this.failers.values()]) fail(error);
      this.failers.clear();
    });
    socket.on("error", () => undefined);
  }

  static async connect(options: CoreConnectionOptions = {}): Promise<GraftClient> {
    const state = await resolveConnection(options);
    // Remote daemons check this bearer header at the upgrade and fail closed with 401; the local
    // loopback daemon ignores it and keeps its hello-token handshake.
    const socket = new WebSocket(state.endpoint, {
      headers: { authorization: `Bearer ${state.token}` },
    });
    // Attached before waiting for open: a remote listener sends core.invite in the same breath
    // as the upgrade response, and the listener must be in place so it is never missed.
    const invite: Promise<string> | undefined = options.invite
      ? new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            socket.terminate();
            reject(noReply("the connection handshake"));
          }, CONNECT_TIMEOUT_MS);
          const onMessage = (raw: unknown) => {
            cleanup();
            try {
              const message = JSON.parse(String(raw)) as Json;
              const token = typeof message.token === "string" ? message.token : "";
              if (message.kind === "core.invite" && token) resolve(token);
              else reject(new Error("Graft refused the connection."));
            } catch {
              reject(new Error("Graft refused the connection."));
            }
          };
          const onClose = (code: number, reason: Buffer) => {
            cleanup();
            reject(new Error(connectionCloseMessage(code, String(reason))));
          };
          const cleanup = () => {
            clearTimeout(timer);
            socket.off("message", onMessage);
            socket.off("close", onClose);
          };
          socket.once("message", onMessage);
          socket.once("close", onClose);
        })
      : undefined;
    // A failed upgrade is reported by the open wait below; keep the invite wait quiet until then.
    invite?.catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      // A stale endpoint whose port accepts but never upgrades must not hang the command.
      const timer = setTimeout(() => {
        socket.terminate();
        reject(noReply("the connection"));
      }, CONNECT_TIMEOUT_MS);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("unexpected-response", (_request, response) => {
        clearTimeout(timer);
        const status = response.statusCode ?? 0;
        socket.terminate();
        reject(
          new Error(
            status === 401
              ? "Graft refused the connection: invalid or missing token."
              : `Graft refused the connection (HTTP ${status}).`,
          ),
        );
      });
      socket.once("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not reach the Graft daemon."));
      });
    });
    const sessionToken = invite ? await invite : state.token;
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(noReply("the connection handshake")),
        CONNECT_TIMEOUT_MS,
      );
      socket.once("message", (raw) => {
        clearTimeout(timer);
        const message = JSON.parse(String(raw)) as Json;
        if (message.kind === "core.ready") resolve();
        else reject(new Error("Graft refused the connection."));
      });
      socket.once("close", (code, reason) => {
        clearTimeout(timer);
        reject(new Error(connectionCloseMessage(code, String(reason))));
      });
    });
    socket.send(
      JSON.stringify({
        kind: "core.hello",
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        clientId: randomUUID(),
        surface: "cli",
        clientPid: process.pid,
        token: sessionToken,
      }),
    );
    await ready;
    const client = new GraftClient(socket);
    // Liveness: ping every 15 s so long waits are never mistaken for a dead daemon. The
    // heartbeat also probes at once after a laptop-sleep-sized gap instead of waiting out the
    // interval, so a socket the sleep/Wi-Fi switch left half-open is found immediately.
    client.pinger = createHeartbeat({
      intervalMs: 15_000,
      onHeartbeat: () =>
        client.socket.send(JSON.stringify({ kind: "ping", requestId: randomUUID() })),
    });
    return client;
  }

  /** Lists Graft's browser tools for outside agents, or calls one in a named session. */
  tool(body: Json, timeoutMs = 11 * 60_000, signal?: AbortSignal): Promise<Json> {
    const requestId = randomUUID();
    const what = `the ${String(body.tool ?? "tool")} request`;
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiting.delete(requestId);
      };
      const cancelInDaemon = () => {
        if (this.waiting.has(requestId) && this.socket.readyState === 1)
          this.socket.send(JSON.stringify({ kind: "core.tool.cancel", requestId }));
      };
      const timer = setTimeout(() => {
        // A local timeout must not leave the daemon still driving Chrome, or a later retry could
        // duplicate a write the first call already performed. Cancel it like an explicit cancel.
        cancelInDaemon();
        finish();
        reject(noReply(what));
      }, timeoutMs);
      // A 2026-07-28 notifications/cancelled stops the call in Graft too, so the session's next
      // cell is not queued behind it. The call is not retried.
      const onAbort = () => {
        cancelInDaemon();
        finish();
        reject(new Error("MCP_REQUEST_CANCELLED: the tool call was cancelled."));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.tool.result") return;
        finish();
        resolve(message);
      });
      if (signal?.aborted) return;
      this.socket.send(JSON.stringify({ ...body, requestId }));
    });
  }

  /** Reads (no `set`) or changes the agent settings; one entry per connected Chrome. */
  settings(set: Json | undefined, timeoutMs = 15_000): Promise<Json[]> {
    return this.settingsResult(set, undefined, timeoutMs).then((result) => result.browsers);
  }

  /** The full settings reply: agent settings per connected Chrome plus daemon-owned settings. */
  settingsResult(
    set: Json | undefined,
    daemon?: Json,
    timeoutMs = 15_000,
  ): Promise<{ browsers: Json[]; daemon?: Json }> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        reject(new Error("Graft did not answer in time. Update Graft if this keeps happening."));
      }, timeoutMs);
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.settings.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        if (typeof message.error === "string" && message.error)
          return reject(new Error(message.error));
        const daemonSettings =
          message.daemon && typeof message.daemon === "object"
            ? (message.daemon as Json)
            : undefined;
        resolve({
          browsers: (message.browsers as Json[] | undefined) ?? [],
          ...(daemonSettings ? { daemon: daemonSettings } : {}),
        });
      });
      this.socket.send(
        JSON.stringify({
          kind: "core.settings",
          requestId,
          ...(set ? { set } : {}),
          ...(daemon ? { daemon } : {}),
        }),
      );
    });
  }

  /** `graft record`'s beat bus in every connected Chrome: arm, disarm, read or clear. */
  film(action: "arm" | "disarm" | "read" | "clear", timeoutMs = 10_000): Promise<Json> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        reject(new Error("Graft did not answer the beat bus in time."));
      }, timeoutMs);
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.film.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        resolve(message);
      });
      this.socket.send(JSON.stringify({ kind: "core.film", requestId, action }));
    });
  }

  /** Runs browser code in the user's Chrome and returns the cell's own value and output. */
  browserRun(
    body: {
      code: string;
      session: string;
      tidyOnExit?: boolean;
      timeoutMs?: number;
      browser?: string;
      browserId?: string;
      adBlock?: boolean;
    },
    timeoutMs?: number,
  ): Promise<Json> {
    const requestId = randomUUID();
    // The cell's own deadline (the daemon's 60s default when none is given) plus a grace period:
    // a dropped frame fails the call instead of hanging it.
    const wait = timeoutMs ?? (body.timeoutMs ?? 60_000) + 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        this.failers.delete(requestId);
        reject(new Error("The browser did not answer in time. Update Graft and retry."));
      }, wait);
      this.failers.set(requestId, (error) => {
        clearTimeout(timer);
        this.waiting.delete(requestId);
        reject(error);
      });
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.browser.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        this.failers.delete(requestId);
        resolve(message);
      });
      this.socket.send(JSON.stringify({ kind: "core.browser.run", requestId, ...body }));
    });
  }

  /** Starts, reports or stops the daemon's DevTools endpoint. */
  cdp(
    body: { action: "start" | "status" | "stop"; port?: number },
    timeoutMs = 20_000,
  ): Promise<Json> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        reject(new Error("Graft did not answer the CDP request in time."));
      }, timeoutMs);
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.cdp.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        resolve(message);
      });
      this.socket.send(JSON.stringify({ kind: "core.cdp", requestId, ...body }));
    });
  }

  /** One request with its own reply kind (core.browsers, core.chat.pin). */
  private ask(kind: string, body: Json, replyKind: string, timeoutMs = 15_000): Promise<Json> {
    const requestId = typeof body.requestId === "string" ? body.requestId : randomUUID();
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiting.delete(requestId);
        this.failers.delete(requestId);
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error("Graft did not answer in time. Update Graft if this keeps happening."));
      }, timeoutMs);
      this.failers.set(requestId, (error) => {
        finish();
        reject(error);
      });
      this.waiting.set(requestId, (message) => {
        if (message.kind !== replyKind) return;
        finish();
        resolve(message);
      });
      this.socket.send(JSON.stringify({ ...body, kind, requestId }));
    });
  }

  /** `graft live`: start, list or stop the daemon's live viewers. */
  async live(body: {
    liveView: "start" | "stop" | "list";
    title?: string;
    id?: string;
  }): Promise<unknown> {
    const reply = await this.ask("core.live", body, "core.live.result", 15_000);
    if (typeof reply.error === "string") throw new Error(reply.error);
    return reply.result;
  }

  /** `graft handoff`: start, list, stop, revoke or inspect outcome of a live tab hand-off. */
  async handoff(body: {
    handoff: "start" | "stop" | "revoke" | "outcome" | "list";
    tabId?: number;
    browser?: string;
    ttlSeconds?: number;
    bind?: string;
    publicUrl?: string;
    reconnectGraceSeconds?: number;
    tunnel?: boolean;
    focus?: Record<string, unknown>;
    id?: string;
  }): Promise<unknown> {
    // A first --tunnel use may download and verify the tunnel binary before answering.
    const reply = await this.ask("core.handoff", body, "core.handoff.result", 180_000);
    if (typeof reply.error === "string") throw new Error(reply.error);
    return reply.result;
  }

  /** Scoped per-site session carryover: prepare, export or import over the authenticated link. */
  carryover(body: Json, timeoutMs = 120_000): Promise<Json> {
    return this.ask("core.carryover", body, "core.carryover.result", timeoutMs);
  }

  /** Zero-config P2P pairing: create a one-time ticket, join with one, status or revoke. */
  async pair(
    body: {
      action: "create" | "join" | "status" | "revoke";
      ticket?: string;
      name?: string;
      direct?: string[];
      relay?: boolean;
      deviceId?: string;
    },
    timeoutMs = 180_000,
  ): Promise<Json> {
    const reply = await this.ask("core.pair", body, "core.pair.result", timeoutMs);
    if (reply.ok !== true) throw new Error(String(reply.error ?? "P2P pairing failed."));
    return (reply.result as Json | undefined) ?? {};
  }

  /** Server-side revocation of this remote pairing's device credential. */
  remoteRevoke(timeoutMs = 10_000): Promise<Json> {
    return this.ask("core.remote.revoke", {}, "core.remote.revoke.result", timeoutMs);
  }

  /** The app-level health ping: daemon, extension and engine, not a socket ping. */
  health(timeoutMs = 2500): Promise<Json> {
    return this.ask("core.health", {}, "core.health.result", timeoutMs);
  }

  /** One event-loop round trip answered by the daemon itself (remote doctor latency probe). */
  ping(timeoutMs = 5000): Promise<void> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        reject(new Error("Graft did not answer the ping in time."));
      }, timeoutMs);
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.ping.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        if (message.ok === true) resolve();
        else reject(new Error("Graft refused the ping."));
      });
      this.socket.send(JSON.stringify({ kind: "core.ping", requestId }));
    });
  }

  /** Routines, cells and abilities still running. Older daemons never answer this. */
  activity(timeoutMs = 1500): Promise<{ idle: boolean; busy: string[] }> {
    return this.ask("core.activity", {}, "core.activity.result", timeoutMs).then((message) => ({
      idle: message.idle === true,
      busy: Array.isArray(message.busy)
        ? message.busy.filter((item): item is string => typeof item === "string")
        : [],
    }));
  }

  /** Lists the connected browsers (one per Chrome profile), naming one first if asked. */
  browsers(rename?: { browser: string; name: string }): Promise<Json> {
    return this.ask("core.browsers", rename ? { rename } : {}, "core.browsers.result");
  }

  /** Keeps a session in the named browser: its steps run only there. */
  async pinChat(chatId: string, browser: string): Promise<void> {
    const reply = await this.ask("core.chat.pin", { chatId, browser }, "core.chat.pinned");
    if (reply.ok !== true) throw new Error(String(reply.error ?? `Could not use ${browser}.`));
  }

  /** Sends tabs and public site capabilities to another Graft daemon (`graft tab send`). */
  async tabReceive(body: Json, timeoutMs = 120_000): Promise<Json> {
    const reply = await this.ask("core.tab.receive", body, "core.tab.receive.result", timeoutMs);
    const details = {
      ...(reply.actionReceipt !== undefined ? { actionReceipt: reply.actionReceipt } : {}),
      ...(reply.lastVerifiedStep !== undefined ? { lastVerifiedStep: reply.lastVerifiedStep } : {}),
      ...(reply.uncertain !== undefined ? { uncertain: reply.uncertain } : {}),
    };
    const message = typeof reply.error === "string" ? reply.error : "";
    if (reply.uncertain !== undefined || /OUTCOME_UNKNOWN/.test(message))
      throw new RemoteOutcomeUnknownError(
        message || "OUTCOME_UNKNOWN: the remote write may have happened; inspect before retrying.",
        details,
      );
    if (message) throw new RemoteRefusalError(message);
    if (reply.ok !== true)
      throw new RemoteRefusalError("The remote Graft did not confirm the tab handoff.");
    return reply;
  }

  /** `graft attention`: the hand-offs waiting on the user, or answer one by id. */
  attentionQueue(body: {
    action: "list" | "resolve";
    id?: string;
    answer?: "done" | "cancelled";
  }): Promise<Json> {
    return this.ask("core.waiting", body, "core.waiting.result");
  }

  /** Real observed site/account facts on the selected daemon's browser profile. */
  siteAccount(
    body: { site: string; account?: string; profile?: string },
    timeoutMs = 12_000,
  ): Promise<Json> {
    return this.ask("core.site-account", body, "core.site-account.result", timeoutMs);
  }

  /** Unified HumanRequest lifecycle over Core (approvals/attention/remote-view). */
  approvals(
    body: {
      action: "state" | "open" | "takeover" | "handback" | "approve" | "deny" | "check" | "url";
      id?: string;
    },
    timeoutMs = 15_000,
  ): Promise<Json> {
    return this.ask("core.approvals", body, "core.approvals.result", timeoutMs);
  }

  /** Daemon-owned Patches slugs and links on the selected host. */
  patches(
    body: { action: "list" | "url" | "open"; slug?: string },
    timeoutMs = 15_000,
  ): Promise<Json> {
    return this.ask("core.patches", body, "core.patches.result", timeoutMs);
  }

  /** Daemon-owned triggers on the selected host. */
  triggers(
    body: {
      action: "create" | "list" | "delete";
      on?: "url" | "dom" | "ws" | "download";
      match?: string;
      run?: string;
      webhook?: string;
      id?: string;
    },
    timeoutMs = 15_000,
  ): Promise<Json> {
    return this.ask("core.triggers", body, "core.triggers.result", timeoutMs);
  }

  /** The selected daemon's mapped-site registry (never silently the controller's local file). */
  sites(timeoutMs = 15_000): Promise<Json> {
    return this.ask("core.sites", {}, "core.sites.result", timeoutMs);
  }

  /** Reads or changes the sites agents may not use (the extension's settings list). */
  blocked(body: { action: "read" | "add" | "remove"; site?: string }): Promise<Json> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId);
        reject(new Error("Graft did not answer in time. Update Graft if this keeps happening."));
      }, 15_000);
      this.waiting.set(requestId, (message) => {
        if (message.kind !== "core.blocked-sites.result") return;
        clearTimeout(timer);
        this.waiting.delete(requestId);
        resolve(message);
      });
      this.socket.send(JSON.stringify({ kind: "core.blocked-sites", requestId, ...body }));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pinger?.stop();
    // The CLI is exiting: drop the socket now instead of waiting for a close handshake that can
    // keep the process (and a command substitution's stdout pipe) alive for minutes on macOS.
    this.socket.terminate();
  }

  private receive(message: Json): void {
    if (typeof message.requestId === "string") this.waiting.get(message.requestId)?.(message);
  }
}
