// Client-side P2P pairing link: redeems a one-time `graft-pair:` ticket, keeps a mutually
// authenticated encrypted link alive to the paired host (direct first, relay fallback), reports
// bounded source presence, answers on-demand source RPC (list/observe/export), and exposes the
// paired host's Core over a local loopback WebSocket proxy (`pair://<id>` remotes).
import { WebSocket } from "ws";
import {
  CarryoverExportResultSchema,
  PairRpcRequestSchema,
  PairStreamCloseSchema,
  PairStreamDataSchema,
  PairStreamErrorSchema,
  PairStreamOpenedSchema,
  PairingAcceptedSchema,
  PairingChallengeSchema,
  PairingEncryptedFrameSchema,
  PairingResumedSchema,
  PairedPresenceSchema,
  type PairingTicket,
} from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { trustCarryoverIssuer } from "./carryover-grants.js";
import {
  PairCipher,
  decodePairingTicket,
  deriveHandshakeKey,
  generateEphemeral,
  handshakeTranscript,
  loadOrCreatePairingIdentity,
  makeProof,
  newId,
  sharedSecret,
  verifyProof,
  type PairingIdentity,
} from "./pairing-crypto.js";
import {
  PairingCoreProxy,
  coreReadyFrame,
  type ProxyLink,
  type ProxyStream,
} from "./pairing-core-proxy.js";
import {
  exportPairedSource,
  observePairedSource,
  pairedPresenceFromBrowser,
} from "./pairing-source.js";
import {
  readPairings,
  writePairProxies,
  writePairings,
  type PairingRecord,
} from "./pairing-store.js";
import { connectWithFallback, type PairConnector, type PairSocket } from "./pairing-transport.js";

export interface PairLinkManagerDeps {
  directory: string;
  hostName: string;
  browser: BrowserControlService;
  allowedProfiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  connect?: PairConnector;
  directTimeoutMs?: number;
  relayTimeoutMs?: number;
  presenceIntervalMs?: number;
  reconnectDelayMs?: number;
}

export interface PairingJoinSummary {
  pairingId: string;
  remoteHostName: string;
  mode: "direct" | "relay";
  connected: boolean;
  capabilities: { direct: boolean; relay: boolean };
}

export interface PairingLinkSummary {
  pairingId: string;
  remoteHostName: string;
  connected: boolean;
  mode?: "direct" | "relay";
  direct: boolean;
  relay: boolean;
  proxyPort?: number;
  createdAt: string;
  lastConnectedAt?: string;
}

interface ClientLink extends ProxyLink {
  record: PairingRecord;
  socket?: PairSocket | undefined;
  cipher?: PairCipher | undefined;
  mode?: "direct" | "relay" | undefined;
  streams: Map<string, ProxyStream>;
}

interface HandshakeResult {
  cipher: PairCipher;
  serverHostName: string;
  grantPublicKey: string;
  deviceId?: string;
  credential?: string;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("PAIRING_PROTOCOL_INVALID: pairing peer sent malformed JSON");
  }
}

function nextPlainMessage(socket: PairSocket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("pairing handshake timed out"));
    }, timeoutMs);
    timer.unref?.();
    const off = socket.onMessage((raw) => {
      clearTimeout(timer);
      off();
      resolve(raw);
    });
    socket.onClose((code, reason) => {
      clearTimeout(timer);
      off();
      reject(new Error(`pairing connection closed (${code}${reason ? ` ${reason}` : ""})`));
    });
  });
}

async function performHandshake(
  socket: PairSocket,
  identity: PairingIdentity,
  input: { kind: "pair"; ticket: PairingTicket } | { kind: "resume"; record: PairingRecord },
): Promise<HandshakeResult> {
  const ephemeral = generateEphemeral();
  const clientNonce = newId(18);
  const expectedServerNode =
    input.kind === "pair" ? input.ticket.nodeId : input.record.serverNodeId;
  const secret = input.kind === "pair" ? input.ticket.secret : input.record.credential;
  const hello =
    input.kind === "pair"
      ? {
          type: "pair.hello",
          v: 1,
          ticketId: input.ticket.ticketId,
          clientNodeId: identity.nodeId,
          clientEphemeralPub: ephemeral.publicKey,
          clientNonce,
          clientName: "paired-source",
        }
      : {
          type: "pair.resume",
          v: 1,
          deviceId: input.record.id,
          clientNodeId: identity.nodeId,
          clientEphemeralPub: ephemeral.publicKey,
          clientNonce,
        };
  const challengeWait = nextPlainMessage(socket, HANDSHAKE_TIMEOUT_MS);
  socket.send(JSON.stringify(hello));
  const challengeParsed = PairingChallengeSchema.safeParse(parseJson(await challengeWait));
  if (!challengeParsed.success)
    throw new Error("PAIRING_PROTOCOL_INVALID: the host sent an invalid challenge");
  const challenge = challengeParsed.data;
  if (challenge.serverNodeId !== expectedServerNode)
    throw new Error("PAIR_AUTH_FAILED: the host identity does not match the pairing ticket");
  const transcript = handshakeTranscript({
    kind: input.kind,
    ...(input.kind === "pair"
      ? { ticketId: input.ticket.ticketId }
      : { deviceId: input.record.id }),
    serverNodeId: challenge.serverNodeId,
    clientNodeId: identity.nodeId,
    serverEphemeralPub: challenge.serverEphemeralPub,
    clientEphemeralPub: ephemeral.publicKey,
    clientNonce,
    serverNonce: challenge.serverNonce,
  });
  const shared = sharedSecret(ephemeral.privateKey, challenge.serverEphemeralPub);
  const key = deriveHandshakeKey(shared, secret, transcript);
  if (!verifyProof(key, "server", transcript, challenge.proof))
    throw new Error("PAIR_AUTH_FAILED: the host could not prove it holds the pairing secret");
  const acceptedWait = nextPlainMessage(socket, HANDSHAKE_TIMEOUT_MS);
  socket.send(
    JSON.stringify({ type: "pair.auth", v: 1, proof: makeProof(key, "client", transcript) }),
  );
  const envelope = PairingEncryptedFrameSchema.safeParse(parseJson(await acceptedWait));
  if (!envelope.success)
    throw new Error("PAIRING_PROTOCOL_INVALID: the host sent an invalid acceptance frame");
  const cipher = PairCipher.derive(key, transcript, "client");
  const opened = cipher.open(JSON.stringify(envelope.data));
  if (input.kind === "pair") {
    const accepted = PairingAcceptedSchema.safeParse(opened);
    if (!accepted.success)
      throw new Error("PAIRING_PROTOCOL_INVALID: the host sent an invalid acceptance");
    return {
      cipher,
      serverHostName: accepted.data.serverHostName,
      grantPublicKey: accepted.data.grantPublicKey,
      deviceId: accepted.data.deviceId,
      credential: accepted.data.credential,
    };
  }
  const resumed = PairingResumedSchema.safeParse(opened);
  if (!resumed.success)
    throw new Error("PAIRING_PROTOCOL_INVALID: the host sent an invalid resume acceptance");
  return {
    cipher,
    serverHostName: resumed.data.serverHostName,
    grantPublicKey: resumed.data.grantPublicKey,
  };
}

function observeInput(params: Record<string, unknown>): {
  site: string;
  profile: string;
  account?: string;
  tabId?: number;
} {
  if (typeof params.site !== "string" || typeof params.profile !== "string")
    throw new Error("source.observe needs site and profile");
  return {
    site: params.site,
    profile: params.profile,
    ...(typeof params.account === "string" ? { account: params.account } : {}),
    ...(typeof params.tabId === "number" ? { tabId: params.tabId } : {}),
  };
}

function streamOpened(
  link: ClientLink,
  message: unknown,
  send: (link: ClientLink, body: unknown) => void,
): void {
  const parsed = PairStreamOpenedSchema.safeParse(message);
  if (!parsed.success) return;
  const stream = link.streams.get(parsed.data.streamId);
  if (!stream) return;
  stream.opened = true;
  stream.ws.send(coreReadyFrame());
  for (const queued of stream.queue.splice(0))
    send(link, { type: "stream.data", streamId: parsed.data.streamId, data: queued });
}

function streamData(link: ClientLink, message: unknown): void {
  const parsed = PairStreamDataSchema.safeParse(message);
  if (!parsed.success) return;
  const stream = link.streams.get(parsed.data.streamId);
  if (stream && stream.ws.readyState === WebSocket.OPEN) stream.ws.send(parsed.data.data);
}

function streamClosed(link: ClientLink, streamId: string): void {
  const stream = link.streams.get(streamId);
  if (!stream) return;
  link.streams.delete(streamId);
  try {
    if (stream.ws.readyState === WebSocket.OPEN) stream.ws.close(1000, "stream closed");
  } catch {
    // Already closed.
  }
}

function streamError(link: ClientLink, message: unknown): void {
  const parsed = PairStreamErrorSchema.safeParse(message);
  if (!parsed.success) return;
  const stream = link.streams.get(parsed.data.streamId);
  if (!stream) return;
  link.streams.delete(parsed.data.streamId);
  try {
    stream.ws.close(1011, parsed.data.error.slice(0, 120));
  } catch {
    // Already closed.
  }
}

export class PairLinkManager {
  private identity: PairingIdentity | undefined;
  private pairings: PairingRecord[] = [];
  private links = new Map<string, ClientLink>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private presenceTimer: ReturnType<typeof setInterval> | undefined;
  private starting: Promise<void> | undefined;
  private stopped = false;
  private readonly coreProxy: PairingCoreProxy;

  constructor(private readonly deps: PairLinkManagerDeps) {
    this.coreProxy = new PairingCoreProxy({
      linkFor: (id) => this.links.get(id),
      sendFrame: (id, message) => {
        const link = this.links.get(id);
        if (link) this.sendFrame(link, message);
      },
      portsChanged: () => this.writeProxyFile(),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get presenceIntervalMs(): number {
    return Math.max(50, this.deps.presenceIntervalMs ?? 3_000);
  }

  private get reconnectDelayMs(): number {
    return Math.max(50, this.deps.reconnectDelayMs ?? 5_000);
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
    this.pairings = await readPairings(this.deps.directory);
    for (const record of this.pairings) {
      await this.coreProxy.ensure(record.id).catch(() => undefined);
      this.links.set(record.id, { record, connected: false, streams: new Map() });
      void this.connectExisting(record);
    }
    this.presenceTimer ??= setInterval(
      () => void this.broadcastPresence(),
      this.presenceIntervalMs,
    );
    this.presenceTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = undefined;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const link of this.links.values()) this.teardownLink(link);
    this.links.clear();
    await this.coreProxy.stopAll();
    await writePairProxies(this.deps.directory, []).catch(() => undefined);
    this.starting = undefined;
  }

  list(): PairingLinkSummary[] {
    return this.pairings.map((record) => {
      const link = this.links.get(record.id);
      const mode = link?.mode ?? record.mode;
      const proxyPort = this.coreProxy.portFor(record.id);
      return {
        pairingId: record.id,
        remoteHostName: record.remoteHostName,
        connected: Boolean(link?.connected),
        ...(mode ? { mode } : {}),
        direct: record.direct.length > 0,
        relay: Boolean(record.relay),
        ...(proxyPort !== undefined ? { proxyPort } : {}),
        createdAt: record.createdAt,
        ...(record.lastConnectedAt ? { lastConnectedAt: record.lastConnectedAt } : {}),
      };
    });
  }

  private transportOptions() {
    return {
      ...(this.deps.connect ? { connect: this.deps.connect } : {}),
      ...(this.deps.directTimeoutMs !== undefined
        ? { directTimeoutMs: this.deps.directTimeoutMs }
        : {}),
      ...(this.deps.relayTimeoutMs !== undefined
        ? { relayTimeoutMs: this.deps.relayTimeoutMs }
        : {}),
    };
  }

  async join(rawTicket: string, options: { name?: string } = {}): Promise<PairingJoinSummary> {
    await this.start();
    const identity = this.identity as PairingIdentity;
    const ticket = decodePairingTicket(rawTicket);
    if (ticket.expiresAt <= this.now())
      throw new Error(
        "PAIR_TICKET_EXPIRED: this pairing code has expired; run graft remote pair on the host for a new one.",
      );
    const endpoints = { direct: ticket.direct, ...(ticket.relay ? { relay: ticket.relay } : {}) };
    const result = await connectWithFallback(
      endpoints,
      async (choice) => ({
        ...(await performHandshake(choice.socket, identity, { kind: "pair", ticket })),
        mode: choice.mode,
        socket: choice.socket,
      }),
      this.transportOptions(),
    );
    if (!result.deviceId || !result.credential)
      throw new Error("PAIRING_PROTOCOL_INVALID: the host did not return a device credential");
    const record: PairingRecord = {
      id: result.deviceId,
      remoteHostName: result.serverHostName,
      serverNodeId: ticket.nodeId,
      credential: result.credential,
      direct: [...ticket.direct],
      ...(ticket.relay ? { relay: ticket.relay } : {}),
      mode: result.mode,
      createdAt: new Date(this.now()).toISOString(),
      lastConnectedAt: new Date(this.now()).toISOString(),
    };
    await trustCarryoverIssuer(this.deps.directory, result.serverHostName, result.grantPublicKey);
    this.pairings = [...this.pairings.filter((item) => item.id !== record.id), record];
    await writePairings(this.deps.directory, this.pairings);
    await this.coreProxy.ensure(record.id);
    const prior = this.links.get(record.id);
    if (prior) this.teardownLink(prior);
    const link: ClientLink = {
      record,
      socket: result.socket,
      cipher: result.cipher,
      mode: result.mode,
      connected: true,
      streams: new Map(),
    };
    this.links.set(record.id, link);
    this.attachLink(link);
    void this.sendPresence(link);
    void options;
    return {
      pairingId: record.id,
      remoteHostName: record.remoteHostName,
      mode: result.mode,
      connected: true,
      capabilities: { direct: record.direct.length > 0, relay: Boolean(record.relay) },
    };
  }

  async remove(pairingId: string): Promise<boolean> {
    const record = this.pairings.find((item) => item.id === pairingId);
    if (!record) return false;
    this.pairings = this.pairings.filter((item) => item.id !== pairingId);
    await writePairings(this.deps.directory, this.pairings);
    const link = this.links.get(pairingId);
    if (link) this.teardownLink(link);
    this.links.delete(pairingId);
    const timer = this.reconnectTimers.get(pairingId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(pairingId);
    await this.coreProxy.stop(pairingId);
    return true;
  }

  private async connectExisting(record: PairingRecord): Promise<void> {
    if (this.stopped) return;
    const link: ClientLink = this.links.get(record.id) ?? {
      record,
      connected: false,
      streams: new Map(),
    };
    this.links.set(record.id, link);
    if (link.connected) return;
    const identity = this.identity as PairingIdentity;
    const endpoints = { direct: record.direct, ...(record.relay ? { relay: record.relay } : {}) };
    try {
      const result = await connectWithFallback(
        endpoints,
        async (choice) => ({
          ...(await performHandshake(choice.socket, identity, { kind: "resume", record })),
          mode: choice.mode,
          socket: choice.socket,
        }),
        this.transportOptions(),
      );
      if (this.stopped || !this.pairings.some((item) => item.id === record.id)) {
        result.socket.close();
        return;
      }
      link.record = {
        ...record,
        mode: result.mode,
        lastConnectedAt: new Date(this.now()).toISOString(),
      };
      link.socket = result.socket;
      link.cipher = result.cipher;
      link.mode = result.mode;
      link.connected = true;
      this.pairings = this.pairings.map((item) =>
        item.id === record.id ? (link.record as PairingRecord) : item,
      );
      await trustCarryoverIssuer(
        this.deps.directory,
        result.serverHostName,
        result.grantPublicKey,
      ).catch(() => undefined);
      await writePairings(this.deps.directory, this.pairings).catch(() => undefined);
      await this.coreProxy.ensure(record.id).catch(() => undefined);
      this.attachLink(link);
      void this.sendPresence(link);
    } catch {
      this.scheduleReconnect(record.id);
    }
  }

  private scheduleReconnect(pairingId: string): void {
    if (this.stopped || this.reconnectTimers.has(pairingId)) return;
    if (!this.pairings.some((item) => item.id === pairingId)) return;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(pairingId);
      const record = this.pairings.find((item) => item.id === pairingId);
      if (record) void this.connectExisting(record);
    }, this.reconnectDelayMs);
    timer.unref?.();
    this.reconnectTimers.set(pairingId, timer);
  }

  private attachLink(link: ClientLink): void {
    const socket = link.socket;
    if (!socket) return;
    socket.onMessage((raw) => this.onLinkMessage(link, raw));
    socket.onClose(() => {
      if (!link.connected) return;
      this.teardownLink(link);
      this.scheduleReconnect(link.record.id);
    });
  }

  private teardownLink(link: ClientLink): void {
    link.connected = false;
    const socket = link.socket;
    link.socket = undefined;
    link.cipher = undefined;
    for (const stream of link.streams.values()) {
      try {
        if (stream.ws.readyState === WebSocket.OPEN) stream.ws.close(1011, "PAIR_LINK_OFFLINE");
      } catch {
        // Already closed.
      }
    }
    link.streams.clear();
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
  }

  private sendFrame(link: ClientLink, message: unknown): void {
    if (!link.connected || !link.socket || !link.cipher) return;
    link.socket.send(link.cipher.seal(message));
  }

  private onLinkMessage(link: ClientLink, raw: string): void {
    if (!link.connected || !link.cipher) return;
    let message: unknown;
    try {
      const envelope = PairingEncryptedFrameSchema.safeParse(parseJson(raw));
      if (!envelope.success) throw new Error("frame");
      message = link.cipher.open(JSON.stringify(envelope.data));
    } catch {
      this.teardownLink(link);
      this.scheduleReconnect(link.record.id);
      return;
    }
    this.routeLinkMessage(link, message);
  }

  private routeLinkMessage(link: ClientLink, message: unknown): void {
    const record = message as { type?: unknown } | null;
    const type = record && typeof record.type === "string" ? record.type : "";
    switch (type) {
      case "rpc":
        void this.handleRpc(link, message);
        return;
      case "stream.opened":
        streamOpened(link, message, (l, m) => this.sendFrame(l, m));
        return;
      case "stream.data":
        streamData(link, message);
        return;
      case "stream.close": {
        const parsed = PairStreamCloseSchema.safeParse(message);
        if (parsed.success) streamClosed(link, parsed.data.streamId);
        return;
      }
      case "stream.error":
        streamError(link, message);
        return;
      default:
        return;
    }
  }

  private async runRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "source.list")
      return PairedPresenceSchema.parse(await pairedPresenceFromBrowser(this.deps));
    if (method === "source.ping") return { hostName: this.deps.hostName };
    if (method === "source.observe") return observePairedSource(this.deps, observeInput(params));
    if (method === "source.export")
      return CarryoverExportResultSchema.parse(
        await exportPairedSource(
          {
            browser: this.deps.browser,
            directory: this.deps.directory,
            hostName: this.deps.hostName,
            ...(this.deps.allowedProfiles ? { allowedProfiles: this.deps.allowedProfiles } : {}),
            ...(this.deps.env ? { env: this.deps.env } : {}),
            ...(this.deps.now ? { now: this.deps.now } : {}),
          },
          params as never,
        ),
      );
    throw new Error(`UNSUPPORTED: pair RPC ${method}`);
  }

  private async handleRpc(link: ClientLink, message: unknown): Promise<void> {
    const parsed = PairRpcRequestSchema.safeParse(message);
    if (!parsed.success) return;
    const { id, method, params } = parsed.data;
    const reply = (ok: boolean, result?: unknown, error?: string) =>
      this.sendFrame(link, {
        type: "rpc.result",
        id,
        ok,
        ...(result !== undefined ? { result } : {}),
        ...(error ? { error: error.slice(0, 2000) } : {}),
      });
    try {
      reply(true, await this.runRpc(method, params ?? {}));
    } catch (error) {
      reply(false, undefined, errorText(error));
    }
  }

  private async sendPresence(link: ClientLink): Promise<void> {
    if (!link.connected) return;
    try {
      this.sendFrame(link, await pairedPresenceFromBrowser(this.deps));
    } catch {
      // Presence is best effort; never disturb the link.
    }
  }

  private async broadcastPresence(): Promise<void> {
    for (const link of this.links.values()) if (link.connected) await this.sendPresence(link);
  }

  private async writeProxyFile(): Promise<void> {
    const rows = this.pairings.flatMap((pairing) => {
      const port = this.coreProxy.portFor(pairing.id);
      return port === undefined
        ? []
        : [{ id: pairing.id, port, createdAt: new Date(this.now()).toISOString() }];
    });
    await writePairProxies(this.deps.directory, rows).catch(() => undefined);
  }
}
