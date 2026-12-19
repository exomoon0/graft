// Host-side P2P pairing service: serves a private /pair/v1 WebSocket listener, issues one-time
// 15-minute `graft-pair:` tickets, performs the mutually authenticated X25519/HKDF handshake
// (pairing or resume), keeps paired devices in a 0600 store, and exposes connected paired
// sources (bounded presence + on-demand source RPC) plus an encrypted Core stream for remote
// `--host` access. Direct endpoints are preferred; a free cloudflared quick tunnel is the relay
// fallback and is disclosed honestly. No blanket cookie/history/bookmark sync exists here.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  PAIRING_PATH,
  PAIRING_TICKET_TTL_MS,
  CarryoverExportResultSchema,
  PairingHelloSchema,
  PairingResumeSchema,
  PairedPresenceSchema,
  type PairingCapabilities,
  type PairedPresence,
} from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { localGrantPublicKey } from "./carryover-grants.js";
import {
  PairCipher,
  encodePairingTicket,
  isValidPublicKey,
  loadOrCreatePairingIdentity,
  newId,
  newSecret,
  type PairingIdentity,
} from "./pairing-crypto.js";
import {
  describeCapabilities,
  displayHost,
  errorText,
  isLoopbackBind,
  isLoopbackPeer,
  normalizeEndpoint,
  relayEndpoint,
} from "./pairing-helpers.js";
import { serverChallengeExchange } from "./pairing-handshake-server.js";
import {
  handleSessionFrame,
  sendSessionFrame,
  type CoreConnection,
  type PairSession,
  type PairSessionHost,
} from "./pairing-session.js";
import {
  selectPairedSource,
  type PairedSourceCandidate,
  type PairedSourceSelection,
} from "./pairing-source-select.js";
import { exportPairedSource, observePairedSource } from "./pairing-source.js";
import { readPairedDevices, writePairedDevices, type PairedDeviceRecord } from "./pairing-store.js";
import { validateHandoffBind } from "./tab-handoff-bind.js";
import { siteMatchesHost } from "./site-carryover-scope.js";
import { spawnHandoffTunnel } from "./tab-handoff-tunnel.js";

export { describeCapabilities, normalizePairingTicket } from "./pairing-helpers.js";
export type { PairedSourceSelection } from "./pairing-source-select.js";

export interface PairingTunnel {
  publicUrl: string;
  stop(): void;
}

export interface PairingServiceDeps {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  allowedProfiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Optional named private address to bind (default loopback). */
  bind?: string;
  /** Test seam: spawn a relay tunnel to a local URL. */
  tunnel?: (localUrl: string, directory: string) => Promise<PairingTunnel>;
  /** Test seam: resolve this daemon's local Core endpoint + token. */
  coreConnection?: () => Promise<CoreConnection | undefined>;
}

export interface PairingTicketSummary {
  ticket: string;
  expiresAt: number;
  expiresInSeconds: number;
  capabilities: PairingCapabilities;
  directCount: number;
  relay: boolean;
  relayDetail?: string;
  disclosure: string;
}

export interface PairedSourceDirectory {
  resolveSource(
    siteHost: string,
    requestedProfile?: string,
  ): Promise<PairedSourceSelection | undefined>;
  observeSource(
    deviceId: string,
    input: { site: string; account?: string; profile: string; tabId?: number },
  ): Promise<
    | {
        signedIn?: boolean | "unknown" | undefined;
        account?: string | undefined;
        accounts?: string[] | undefined;
        evidence?: string[] | undefined;
        challenge?: string | undefined;
        observedAt?: string | undefined;
      }
    | undefined
  >;
  exportSource(deviceId: string, input: Record<string, unknown>): Promise<unknown>;
}

interface IssuedTicket {
  ticketId: string;
  secret: string;
  expiresAt: number;
  used: boolean;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 15_000;
const EXPORT_TIMEOUT_MS = 180_000;

export class PairingService implements PairedSourceDirectory {
  private identity: PairingIdentity | undefined;
  private server: ReturnType<typeof createServer> | undefined;
  private wss: WebSocketServer | undefined;
  private port: number | undefined;
  private bind = "127.0.0.1";
  private tickets = new Map<string, IssuedTicket>();
  private sessions = new Map<string, PairSession>();
  private devices: PairedDeviceRecord[] = [];
  private relayTunnel: PairingTunnel | undefined;
  private relayUrl: string | undefined;
  private relayDetail: string | undefined;
  private starting: Promise<void> | undefined;
  private stopped = false;
  private readonly sessionHost: PairSessionHost = {
    sendFrame: (session, message) => sendSessionFrame(session, message),
    closeSession: (session, code, reason) => this.closeSession(session, code, reason),
    handleClientRpc: (session, message) => void this.handleClientRpc(session, message),
    coreConnection: () => this.coreConnection(),
  };

  constructor(private readonly deps: PairingServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private grantPublicKey(): string {
    return localGrantPublicKey(this.deps.directory);
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().catch((error) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async startInternal(): Promise<void> {
    this.identity ??= await loadOrCreatePairingIdentity(this.deps.directory);
    this.devices = await readPairedDevices(this.deps.directory);
    if (this.server) return;
    const configuredBind = this.deps.bind ?? process.env.GRAFT_PAIR_BIND;
    const resolved = validateHandoffBind(configuredBind);
    this.bind = resolved.listen;
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: 12 * 1024 * 1024,
      perMessageDeflate: false,
    });
    this.wss = wss;
    const http = createServer((_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(404, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ error: "not found" }));
    });
    http.on("upgrade", (request, socket, head) => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname !== PAIRING_PATH) {
        socket.destroy();
        return;
      }
      const mode: "direct" | "relay" =
        isLoopbackPeer(request.socket.remoteAddress) && Boolean(this.relayUrl) ? "relay" : "direct";
      wss.handleUpgrade(request, socket, head, (ws) => this.accept(ws, mode));
    });
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, this.bind, () => resolve());
    });
    this.port = (http.address() as AddressInfo).port;
    this.server = http;
  }

  /** The relay/local HTTP base for other surfaces (honest: relay only when tunneled). */
  relayPublicBase(): string | undefined {
    if (!this.relayUrl) return undefined;
    try {
      return new URL(this.relayUrl).origin;
    } catch {
      return undefined;
    }
  }

  get directBind(): string | undefined {
    return this.bind && !isLoopbackBind(this.bind) ? this.bind : undefined;
  }

  /** Loopback listener endpoint (tests and local direct tickets). */
  localEndpoint(): string | undefined {
    return this.port ? `ws://127.0.0.1:${this.port}${PAIRING_PATH}` : undefined;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.relayTunnel?.stop();
    this.relayTunnel = undefined;
    this.relayUrl = undefined;
    for (const session of this.sessions.values()) this.closeSession(session, 1001, "shutdown");
    this.sessions.clear();
    for (const pending of this.tickets.values()) pending.used = true;
    this.tickets.clear();
    const wss = this.wss;
    this.wss = undefined;
    if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (server)
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    this.starting = undefined;
  }

  private pruneTickets(): void {
    const now = this.now();
    for (const [id, ticket] of this.tickets)
      if (ticket.used || ticket.expiresAt <= now) this.tickets.delete(id);
  }

  private directEndpoints(explicit: string[] | undefined): string[] {
    const direct = new Set<string>();
    for (const raw of explicit ?? []) direct.add(normalizeEndpoint(raw));
    if (this.bind && !isLoopbackBind(this.bind) && this.port)
      direct.add(normalizeEndpoint(`ws://${displayHost(this.bind)}:${this.port}${PAIRING_PATH}`));
    return [...direct];
  }

  private async relayForTicket(
    wantsRelay: boolean,
  ): Promise<{ relay?: string; relayDetail?: string }> {
    if (!wantsRelay) return this.relayUrl ? { relay: this.relayUrl } : {};
    try {
      const tunnel = await this.ensureRelay();
      return { relay: relayEndpoint(tunnel.publicUrl) };
    } catch (error) {
      return { relayDetail: errorText(error).slice(0, 300) };
    }
  }

  async createTicket(
    options: { direct?: string[]; relay?: boolean } = {},
  ): Promise<PairingTicketSummary> {
    await this.start();
    this.pruneTickets();
    const identity = this.identity as PairingIdentity;
    const directList = this.directEndpoints(options.direct);
    const relayResult = await this.relayForTicket(options.relay !== false);
    const relay = relayResult.relay ?? (options.relay === false ? undefined : this.relayUrl);
    const relayDetail = relayResult.relayDetail ?? this.relayDetail;
    const ticketId = newId(12);
    const secret = newSecret();
    const expiresAt = this.now() + PAIRING_TICKET_TTL_MS;
    const ticket = {
      v: 1 as const,
      ticketId,
      nodeId: identity.nodeId,
      hostName: this.deps.hostName,
      secret,
      expiresAt,
      direct: directList,
      ...(relay ? { relay } : {}),
      capabilities: { direct: directList.length > 0, relay: Boolean(relay) },
      ...(relayDetail ? { relayDetail } : {}),
    };
    this.tickets.set(ticketId, { ticketId, secret, expiresAt, used: false });
    return {
      ticket: encodePairingTicket(ticket),
      expiresAt,
      expiresInSeconds: Math.round(PAIRING_TICKET_TTL_MS / 1000),
      capabilities: ticket.capabilities,
      directCount: directList.length,
      relay: Boolean(relay),
      ...(relayDetail ? { relayDetail } : {}),
      disclosure: describeCapabilities(ticket),
    };
  }

  private async ensureRelay(): Promise<PairingTunnel> {
    if (this.relayTunnel) return this.relayTunnel;
    if (!this.port) throw new Error("pair listener is not running");
    const localUrl = `http://${displayHost(this.bind)}:${this.port}`;
    const spawn =
      this.deps.tunnel ?? ((url: string, directory: string) => spawnHandoffTunnel(url, directory));
    const tunnel = await spawn(localUrl, this.deps.directory);
    this.relayTunnel = tunnel;
    this.relayUrl = relayEndpoint(tunnel.publicUrl);
    return tunnel;
  }

  listDevices(): Array<{
    deviceId: string;
    name?: string;
    clientHostName?: string;
    connected: boolean;
    mode?: "direct" | "relay";
    lastSeenAt?: string;
    createdAt: string;
  }> {
    return this.devices.map((device) => {
      const session = this.sessions.get(device.deviceId);
      const mode = session?.mode ?? device.lastMode;
      return {
        deviceId: device.deviceId,
        ...(device.name ? { name: device.name } : {}),
        ...(device.clientHostName ? { clientHostName: device.clientHostName } : {}),
        connected: Boolean(session && !session.closed),
        ...(mode ? { mode } : {}),
        ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
        createdAt: device.createdAt,
      };
    });
  }

  async revokeDevice(deviceId: string, options: { deferCloseMs?: number } = {}): Promise<boolean> {
    await this.start();
    const before = this.devices.length;
    this.devices = this.devices.filter((device) => device.deviceId !== deviceId);
    if (this.devices.length === before) return false;
    await writePairedDevices(this.deps.directory, this.devices);
    const session = this.sessions.get(deviceId);
    if (session) {
      const close = () => this.closeSession(session, 1008, "PAIRING_REVOKED");
      if (options.deferCloseMs && options.deferCloseMs > 0) {
        const timer = setTimeout(close, options.deferCloseMs);
        timer.unref?.();
      } else close();
    }
    return true;
  }

  private accept(socket: WebSocket, mode: "direct" | "relay"): void {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.close(1008, "PAIR_HANDSHAKE_TIMEOUT");
      }
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    const fail = (reason: string) => {
      clearTimeout(timer);
      try {
        socket.close(1008, reason);
      } catch {
        // Already closed.
      }
    };
    const onMessage = (data: unknown) => {
      if (settled) return;
      socket.off("message", onMessage);
      clearTimeout(timer);
      let candidate: unknown;
      try {
        candidate = JSON.parse(
          Buffer.isBuffer(data) ? data.toString("utf8") : String(data),
        ) as unknown;
      } catch {
        settled = true;
        return fail("PAIR_INVALID_HELLO");
      }
      const type = (candidate as { type?: unknown } | null)?.type;
      if (type !== "pair.hello" && type !== "pair.resume") {
        settled = true;
        return fail("PAIR_INVALID_HELLO");
      }
      const work =
        type === "pair.hello"
          ? this.acceptHello(socket, candidate, mode)
          : this.acceptResume(socket, candidate, mode);
      void work.then(
        () => {
          settled = true;
        },
        (error: unknown) => fail(`PAIR_REFUSED:${errorText(error).slice(0, 120)}`),
      );
    };
    socket.on("message", onMessage);
    socket.once("close", () => {
      settled = true;
      clearTimeout(timer);
    });
    socket.once("error", () => undefined);
  }

  private async acceptHello(
    socket: WebSocket,
    candidate: unknown,
    mode: "direct" | "relay",
  ): Promise<void> {
    const hello = PairingHelloSchema.safeParse(candidate);
    if (!hello.success || !isValidPublicKey(hello.data.clientNodeId))
      throw new Error("invalid pairing hello");
    this.pruneTickets();
    const issued = this.tickets.get(hello.data.ticketId);
    if (!issued || issued.used || issued.expiresAt <= this.now())
      throw new Error("pairing ticket is invalid, used or expired");
    // Claim the single-use ticket before the async challenge so two concurrent redemptions
    // cannot both succeed; a failed proof consumes it (fail closed).
    issued.used = true;
    this.tickets.delete(issued.ticketId);
    const identity = this.identity as PairingIdentity;
    const challenge = await serverChallengeExchange({
      socket,
      identity,
      kind: "pair",
      ticketId: issued.ticketId,
      secret: issued.secret,
      clientNodeId: hello.data.clientNodeId,
      clientEphemeralPub: hello.data.clientEphemeralPub,
      clientNonce: hello.data.clientNonce,
      mode,
    });
    if (!challenge.ok) throw new Error("client proof failed");
    const now = new Date(this.now()).toISOString();
    const device: PairedDeviceRecord = {
      deviceId: newId(18),
      ...(hello.data.clientName ? { name: hello.data.clientName } : {}),
      clientNodeId: hello.data.clientNodeId,
      credential: newSecret(),
      ...(hello.data.clientHostName ? { clientHostName: hello.data.clientHostName } : {}),
      createdAt: now,
      lastSeenAt: now,
      lastMode: challenge.mode,
    };
    this.devices = [...this.devices.filter((item) => item.deviceId !== device.deviceId), device];
    await writePairedDevices(this.deps.directory, this.devices);
    const cipher = PairCipher.derive(challenge.key, challenge.transcript, "server");
    socket.send(
      cipher.seal({
        type: "pair.accepted",
        v: 1,
        deviceId: device.deviceId,
        credential: device.credential,
        serverHostName: this.deps.hostName,
        grantPublicKey: this.grantPublicKey(),
      }),
    );
    this.attachSession(socket, device, cipher, challenge.mode, hello.data.clientHostName);
  }

  private async acceptResume(
    socket: WebSocket,
    candidate: unknown,
    mode: "direct" | "relay",
  ): Promise<void> {
    const resume = PairingResumeSchema.safeParse(candidate);
    if (!resume.success || !isValidPublicKey(resume.data.clientNodeId))
      throw new Error("invalid resume request");
    const device = this.devices.find((item) => item.deviceId === resume.data.deviceId);
    if (!device || device.clientNodeId !== resume.data.clientNodeId)
      throw new Error("paired device is unknown or revoked");
    const identity = this.identity as PairingIdentity;
    const challenge = await serverChallengeExchange({
      socket,
      identity,
      kind: "resume",
      deviceId: device.deviceId,
      secret: device.credential,
      clientNodeId: resume.data.clientNodeId,
      clientEphemeralPub: resume.data.clientEphemeralPub,
      clientNonce: resume.data.clientNonce,
      mode,
    });
    if (!challenge.ok) throw new Error("client proof failed");
    const now = new Date(this.now()).toISOString();
    this.devices = this.devices.map((item) =>
      item.deviceId === device.deviceId
        ? { ...item, lastSeenAt: now, lastMode: challenge.mode }
        : item,
    );
    await writePairedDevices(this.deps.directory, this.devices);
    const cipher = PairCipher.derive(challenge.key, challenge.transcript, "server");
    socket.send(
      cipher.seal({
        type: "pair.resumed",
        v: 1,
        serverHostName: this.deps.hostName,
        grantPublicKey: this.grantPublicKey(),
      }),
    );
    this.attachSession(socket, device, cipher, challenge.mode, device.clientHostName);
  }

  private attachSession(
    socket: WebSocket,
    device: PairedDeviceRecord,
    cipher: PairCipher,
    mode: "direct" | "relay",
    clientHostName: string | undefined,
  ): void {
    const prior = this.sessions.get(device.deviceId);
    if (prior) this.closeSession(prior, 1000, "replaced");
    const session: PairSession = {
      deviceId: device.deviceId,
      ...(device.name ? { deviceName: device.name } : {}),
      ...(clientHostName ? { clientHostName } : {}),
      mode,
      socket,
      cipher,
      pending: new Map(),
      streams: new Map(),
      closed: false,
    };
    this.sessions.set(device.deviceId, session);
    socket.on("message", (data) => handleSessionFrame(session, data, this.sessionHost));
    socket.once("close", () => this.closeSession(session, 1000, "closed"));
    socket.on("error", () => undefined);
  }

  private closeSession(session: PairSession, code: number, reason: string): void {
    if (session.closed) return;
    session.closed = true;
    if (this.sessions.get(session.deviceId) === session) this.sessions.delete(session.deviceId);
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("PAIR_LINK_CLOSED: the paired link closed"));
    }
    session.pending.clear();
    for (const stream of session.streams.values()) {
      try {
        stream.socket.close();
      } catch {
        // Already closed.
      }
    }
    session.streams.clear();
    try {
      if (session.socket.readyState === WebSocket.OPEN) session.socket.close(code, reason);
      else session.socket.terminate();
    } catch {
      // Already closed.
    }
  }

  private async handleClientRpc(session: PairSession, message: unknown): Promise<void> {
    const record = message as { id?: unknown; method?: unknown };
    const id = typeof record.id === "string" ? record.id : "";
    const method = typeof record.method === "string" ? record.method : "";
    if (!id) return;
    if (method === "source.ping") {
      this.sendFrame(session, {
        type: "rpc.result",
        id,
        ok: true,
        result: { hostName: this.deps.hostName, deviceId: session.deviceId },
      });
      return;
    }
    this.sendFrame(session, {
      type: "rpc.result",
      id,
      ok: false,
      error: `UNSUPPORTED: pair RPC ${method}`,
    });
  }

  private sendFrame(session: PairSession, message: unknown): void {
    sendSessionFrame(session, message);
  }

  private async coreConnection(): Promise<CoreConnection | undefined> {
    if (this.deps.coreConnection) return this.deps.coreConnection();
    try {
      const parsed = JSON.parse(
        await readFile(join(this.deps.directory, "core-connection.json"), "utf8"),
      ) as Record<string, unknown>;
      if (typeof parsed.endpoint !== "string" || typeof parsed.token !== "string") return undefined;
      const url = new URL(parsed.endpoint);
      if (url.protocol !== "ws:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost"))
        return undefined;
      return { endpoint: parsed.endpoint, token: parsed.token };
    } catch {
      return undefined;
    }
  }

  private rpc(
    session: PairSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (session.closed)
      return Promise.reject(new Error("PAIR_LINK_CLOSED: the paired link closed"));
    const id = newId(12);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`PAIR_RPC_TIMEOUT: paired host did not answer ${method}`));
      }, timeoutMs);
      timer.unref?.();
      session.pending.set(id, { resolve, reject, timer });
      this.sendFrame(session, { type: "rpc", id, method, params });
    });
  }

  private async presenceOf(session: PairSession): Promise<PairedPresence | undefined> {
    if (session.presence) return session.presence;
    try {
      const result = await this.rpc(session, "source.list", {}, RPC_TIMEOUT_MS);
      const parsed = PairedPresenceSchema.safeParse(result);
      if (parsed.success) {
        session.presence = parsed.data;
        return parsed.data;
      }
    } catch {
      // Presence is best effort; unavailable means no paired source offer.
    }
    return undefined;
  }

  async resolveSource(
    siteHost: string,
    requestedProfile?: string,
  ): Promise<PairedSourceSelection | undefined> {
    const candidates: PairedSourceCandidate[] = [];
    for (const session of [...this.sessions.values()]) {
      if (session.closed) continue;
      const presence = await this.presenceOf(session);
      if (!presence) continue;
      for (const profile of presence.profiles) {
        candidates.push({
          deviceId: session.deviceId,
          hostName: presence.hostName || session.clientHostName || "paired",
          profileId: profile.profileId,
          ...(profile.profileName ? { profileName: profile.profileName } : {}),
          tabs: profile.tabs,
          siteTabs: profile.tabs.filter((tab) => siteMatchesHost(siteHost, tab.site)),
        });
      }
    }
    return selectPairedSource(candidates, requestedProfile);
  }

  async observeSource(
    deviceId: string,
    input: { site: string; account?: string; profile: string; tabId?: number },
  ): Promise<
    | {
        signedIn?: boolean | "unknown" | undefined;
        account?: string | undefined;
        accounts?: string[] | undefined;
        evidence?: string[] | undefined;
        challenge?: string | undefined;
        observedAt?: string | undefined;
      }
    | undefined
  > {
    const session = this.sessions.get(deviceId);
    if (!session || session.closed) return undefined;
    try {
      const result = await this.rpc(session, "source.observe", { ...input }, RPC_TIMEOUT_MS);
      if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
      return result as {
        signedIn?: boolean | "unknown";
        account?: string;
        accounts?: string[];
        evidence?: string[];
        challenge?: string;
        observedAt?: string;
      };
    } catch {
      return undefined;
    }
  }

  async exportSource(deviceId: string, input: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(deviceId);
    if (!session || session.closed)
      throw new Error("PAIR_LINK_OFFLINE: the paired source browser is not connected");
    const result = await this.rpc(session, "source.export", input, EXPORT_TIMEOUT_MS);
    return CarryoverExportResultSchema.parse(result);
  }

  async localObserve(input: {
    site: string;
    account?: string;
    profile: string;
    tabId?: number;
  }): Promise<unknown> {
    return observePairedSource(
      { browser: this.deps.browser, directory: this.deps.directory },
      input,
    );
  }

  async localExport(input: Record<string, unknown>): Promise<unknown> {
    return exportPairedSource(
      {
        browser: this.deps.browser,
        directory: this.deps.directory,
        hostName: this.deps.hostName,
        ...(this.deps.allowedProfiles ? { allowedProfiles: this.deps.allowedProfiles } : {}),
        ...(this.deps.env ? { env: this.deps.env } : {}),
        ...(this.deps.now ? { now: this.deps.now } : {}),
      },
      input as never,
    );
  }
}
