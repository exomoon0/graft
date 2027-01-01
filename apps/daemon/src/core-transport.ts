import { randomBytes } from "node:crypto";
import { writeFile, rename, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { once } from "node:events";
import type { RoutineOwnerScope } from "@graft/domain";
import { CoreHelloSchema, SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { SqliteChangeSetsStore, SqliteEventLog, type openChatStore } from "@graft/store";
import { WebSocket, WebSocketServer } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import type { ProductionRuntime } from "./production-runtime.js";
import { watchSocketHealth } from "./socket-health.js";
import { watchClientSocket } from "./client-liveness.js";
import { registerApprovalsUrl } from "./approvals-url.js";
import { PATCH_DIRECTORY_NAME, startPatchesServer, type PatchesServer } from "./patches-server.js";
import { startConnectionsServer, type ConnectionsServer } from "./connections-server.js";
import { handleCoreFilm } from "./film-relay.js";
import { handleCoreLive, liveViews } from "./live-view-route.js";
import { handleCoreHandoff } from "./tab-handoff.js";
import { coreCarryoverDeps, handleCoreCarryover } from "./core-carryover.js";
import type { RemoteViewServer } from "./remote-view-server.js";
import type { ApprovalsServer } from "./approvals.js";
import type { PairingService } from "./pairing-service.js";
import type { PairLinkManager } from "./pairing-client.js";
import { handleCorePair } from "./pairing-core.js";
import { installHandoffServices } from "./handoff-services.js";
import { mountApprovals, startRemoteViewMount, wireRemoteView } from "./core-surfaces.js";
import {
  createTransportPairing,
  resolveSharedBind,
  startPairingRuntime,
  stopPairingRuntime,
} from "./pairing-runtime.js";
import { wireRequestRecords } from "./request-records.js";
import { useChangeSets, useTabHandoffs } from "./host-requests.js";
import { handleBlockedSites } from "./core-blocked-sites.js";
import { handleWaitingMessage } from "./core-waiting.js";
import { handleBrowsers, handleChatPin, pin } from "./core-browsers.js";
import { sessionChatId } from "./site-browser.js";
import { handleBrowserRun } from "./core-browser.js";
import { handleCoreTabReceive } from "./remote-tab-send.js";
import {
  handleCoreApprovals,
  handleCorePatches,
  handleCoreSiteAccount,
  handleCoreSites,
  handleCoreTriggers,
} from "./core-targets.js";
import { guardCoreProfile } from "./core-profile-guard.js";
import { readDaemonSettingsFile } from "./daemon-settings.js";
import { hostIdentity } from "./host-identity.js";
import {
  appendCoreEvent,
  coreTransportLinks,
  handleSettings,
  startSqliteHygiene,
  writeCoreConnection,
  type CoreRouteExtras,
} from "./core-support.js";
import { coreIngressRefusal } from "./trusted-proxy.js";
import { handleCdpRequest } from "./core-cdp.js";
import { handleCoreHealth, handleCorePing } from "./core-health.js";
import {
  coreReliabilityFields,
  resetCoreConnections,
  terminateClients,
} from "./core-reliability.js";
import { handleCoreSigninCapabilities } from "./core-signin-capabilities.js";
import {
  handleCoreRemoteRevoke,
  loadRemoteRevocations,
  remoteRevokeTarget,
  tokenDigest,
} from "./remote-revocation.js";
import { webAuthnRelay } from "./webauthn-proxy-relay.js";
import { handleCoreActivity, idleActivity, type ActivityCounts } from "./daemon-activity.js";
import type { McpBridge } from "./mcp-code-bridge.js";
import { handleToolRequest } from "./core-external-tool.js";
import { watcherOwner } from "./routine-tool.js";
export { handleToolRequest } from "./core-external-tool.js";
import {
  hostAllowed,
  tokensEqual,
  upgradePath,
  writeRemoteReply,
  type RemoteListenConfig,
  type RemoteScope,
} from "./remote-bind.js";
/** What the core transport needs from the runtime: browser control, the waiting runtime (the
 * approvals inbox and `graft attention`), the store (routine scopes) and the MCP bridge. */
export interface CoreDeps {
  routines?: ProductionRuntime["routines"];
  browserControl: BrowserControlService;
  waiting?: AttentionRuntime;
  store: ReturnType<typeof openChatStore>;
  mcpBridge?: McpBridge;
}

export type { ProductionRuntime };
export interface CoreTransportOptions {
  /** Explicit opt-in remote listener. Omitted: the Core endpoint stays 127.0.0.1-only. */
  remote?: RemoteListenConfig | undefined;
  /** Trusted server-side owner/profile scope for the loopback patches mount's watcher reads. */
  watcherOwner?: RoutineOwnerScope | undefined;
}

export interface CoreTransport {
  close(): Promise<void>;
  resetConnections(): number;
  approvalsUrl?: string;
  patchesUrl?: string;
  connectionsUrl?: string;
  /** Loopback remote-view URL (interactive view + one-tap request links). */
  remoteViewUrl?: string;
  /** Present only when the operator opted into a remote listener. */
  remote?: { endpoint: string; host: string; port: number };
}

export async function startCoreTransport(
  directory: string,
  deps: CoreDeps,
  activity: () => ActivityCounts = idleActivity,
  options: CoreTransportOptions = {},
): Promise<CoreTransport> {
  const browser = deps.browserControl;
  const hostName = hostIdentity();
  const extras: CoreRouteExtras = { hostName };
  const savedDaemonSettings = await readDaemonSettingsFile(directory).catch(() => undefined);
  if (savedDaemonSettings) browser.setDomainPaceMs(savedDaemonSettings.domainPaceMs);
  const token = randomBytes(32).toString("base64url");
  browser.tabHandoffs().setDataDirectory(directory);
  const pairing = createTransportPairing({
    browser,
    directory,
    hostName,
    profiles: options.remote?.profiles,
    env: process.env,
  });
  extras.pairing = pairing;
  const { service: pairingService, client: pairLink } = pairing;
  const tailnetBind = installHandoffServices(
    browser,
    directory,
    hostName,
    extras,
    options.remote?.host,
    pairingService,
  );
  const changeSets = new SqliteChangeSetsStore(directory);
  useChangeSets(changeSets);
  // The append-only event log: this daemon's epoch fences out any older owner's late writes.
  const events = new SqliteEventLog(directory);
  appendCoreEvent(events, "core.start", { pid: process.pid, epoch: events.epoch });
  const hygiene = startSqliteHygiene(events, changeSets);
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: "/core/v1",
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
    verifyClient: (info, callback) => {
      const refused = coreIngressRefusal(info.req);
      if (refused) callback(false, refused.status, refused.error);
      else callback(true);
    },
  });
  server.on("connection", (socket) =>
    authenticate(socket, token, deps, directory, activity, {}, extras),
  );
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Core endpoint unavailable");
  const path = join(directory, "core-connection.json");
  try {
    await writeCoreConnection(path, token, address.port);
  } catch (error) {
    server.close();
    throw error;
  }
  await startPairingRuntime(pairing);
  const sharedBind = resolveSharedBind(tailnetBind, pairingService);
  if (sharedBind) browser.tabHandoffs().setDefaultBind(sharedBind);
  const { remote, remoteView, offRemotePresence, approvals } = await startRemoteSurfaces({
    options,
    deps,
    directory,
    activity,
    extras,
    path,
    server,
    pairing,
    browser,
    hostName,
    sharedBind,
  });
  const [patches, connections] = await startDaemonMounts(
    directory,
    options.watcherOwner ?? watcherOwner("cli"),
  );
  const cleanupBase = { directory, path, server, browser, hygiene, changeSets, events };
  const surfaceBase = { remote, approvals, patches, connections, remoteView, offRemotePresence };
  return {
    ...coreTransportLinks(approvals, patches, remote, remoteView, connections),
    resetConnections: () => resetCoreConnections(server.clients, remote, remoteView),
    close: () => closeCoreTransport({ ...cleanupBase, ...surfaceBase, pairingService, pairLink }),
  };
}
async function startRemoteSurfaces(input: {
  options: CoreTransportOptions;
  deps: CoreDeps;
  directory: string;
  activity: () => ActivityCounts;
  extras: CoreRouteExtras;
  path: string;
  server: WebSocketServer;
  pairing: ReturnType<typeof createTransportPairing>;
  browser: BrowserControlService;
  hostName: string;
  sharedBind: string | undefined;
}): Promise<{
  remote: Awaited<ReturnType<typeof startRemoteListener>> | undefined;
  remoteView: RemoteViewServer | undefined;
  offRemotePresence: (() => void) | undefined;
  approvals: ApprovalsServer | undefined;
}> {
  const { options, deps, directory, activity, extras, pairing, browser, hostName, sharedBind } =
    input;
  let remote: Awaited<ReturnType<typeof startRemoteListener>> | undefined;
  try {
    remote = await startRemoteIfConfigured(options.remote, deps, directory, activity, extras);
  } catch (error) {
    await unlink(input.path).catch(() => undefined);
    await stopPairingRuntime(pairing);
    input.server.close();
    throw error;
  }
  const remoteView = await startRemoteViewMount(directory, browser, hostName, deps, sharedBind);
  const offRemotePresence = remoteView ? wireRemoteView(remoteView, browser) : undefined;
  wireRequestRecords(directory, deps.waiting);
  const approvals = await mountApprovals(
    browser,
    deps.waiting,
    directory,
    hostName,
    sharedBind,
    remoteView,
    extras,
  );
  return { remote, remoteView, offRemotePresence, approvals };
}

async function startRemoteIfConfigured(
  config: RemoteListenConfig | undefined,
  deps: CoreDeps,
  directory: string,
  activity: () => ActivityCounts,
  extras: CoreRouteExtras,
): Promise<Awaited<ReturnType<typeof startRemoteListener>> | undefined> {
  if (!config) return undefined;
  return startRemoteListener(config, deps, directory, activity, extras);
}

interface CoreCleanup {
  directory: string;
  path: string;
  server: WebSocketServer;
  browser: BrowserControlService;
  hygiene: NodeJS.Timeout;
  changeSets: SqliteChangeSetsStore;
  events: SqliteEventLog;
  remote: Awaited<ReturnType<typeof startRemoteListener>> | undefined;
  approvals: ApprovalsServer | undefined;
  patches: PatchesServer | undefined;
  connections: ConnectionsServer | undefined;
  remoteView: RemoteViewServer | undefined;
  offRemotePresence: (() => void) | undefined;
  pairingService: PairingService;
  pairLink: PairLinkManager;
}

async function closeCoreTransport(cleanup: CoreCleanup): Promise<void> {
  const { directory, path, server, browser, remoteView, offRemotePresence } = cleanup;
  registerApprovalsUrl(undefined);
  await stopPairingRuntime({ service: cleanup.pairingService, client: cleanup.pairLink });
  await cleanup.remote?.close().catch(() => undefined);
  await unlink(join(directory, "remote-connection.json")).catch(() => undefined);
  await unlink(path).catch(() => undefined);
  await unlink(join(directory, "approvals-connection.json")).catch(() => undefined);
  await unlink(join(directory, `${PATCH_DIRECTORY_NAME}-connection.json`)).catch(() => undefined);
  await unlink(join(directory, "connections-connection.json")).catch(() => undefined);
  await unlink(join(directory, "remote-view-connection.json")).catch(() => undefined);
  offRemotePresence?.();
  await remoteView?.close().catch(() => undefined);
  await cleanup.approvals?.close().catch(() => undefined);
  await cleanup.patches?.close().catch(() => undefined);
  await cleanup.connections?.close().catch(() => undefined);
  // Viewers belong to this daemon: they close with it.
  await liveViews.closeAll();
  webAuthnRelay.close();
  await browser.tabHandoffs().closeAll();
  browser.tabHandoffs().setUnifiedHandler(undefined);
  useChangeSets(undefined);
  useTabHandoffs(undefined);
  clearInterval(cleanup.hygiene);
  appendCoreEvent(cleanup.events, "core.stop", { pid: process.pid });
  cleanup.changeSets.close();
  cleanup.events.close();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/**
 * The patches mount rides this daemon like the approvals inbox: a loopback-only static server
 * for `<dataDir>/patches/<slug>/`, its base link left beside the core connection file (0600).
 */
async function startPatchesMount(
  directory: string,
  owner: RoutineOwnerScope,
): Promise<PatchesServer | undefined> {
  const patches = await startPatchesServer({
    dataDirectory: directory,
    watcherOwner: owner,
  }).catch(() => undefined);
  if (!patches) return undefined;
  const patchesPath = join(directory, `${PATCH_DIRECTORY_NAME}-connection.json`);
  await writeFile(
    patchesPath + ".tmp",
    JSON.stringify({
      url: patches.url,
      origin: patches.origin,
      port: patches.port,
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(patchesPath + ".tmp", patchesPath))
    .catch(() => undefined);
  return patches;
}

async function startDaemonMounts(
  directory: string,
  owner: RoutineOwnerScope,
): Promise<[PatchesServer | undefined, ConnectionsServer | undefined]> {
  return Promise.all([startPatchesMount(directory, owner), startConnectionsMount(directory)]);
}

/**
 * The connections mount rides this daemon beside approvals and patches: a loopback-only page
 * and guarded API showing site/profile, permitted account, verification time, ops/patches/watchers,
 * effective principals, and revoke controls. Never exposes passwords, cookies, or tokens.
 */
async function startConnectionsMount(directory: string): Promise<ConnectionsServer | undefined> {
  const connections = await startConnectionsServer({
    dataDirectory: directory,
  }).catch(() => undefined);
  if (!connections) return undefined;
  const connectionsPath = join(directory, "connections-connection.json");
  await writeFile(
    connectionsPath + ".tmp",
    JSON.stringify({
      url: connections.url,
      origin: connections.origin,
      port: connections.port,
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(connectionsPath + ".tmp", connectionsPath))
    .catch(() => undefined);
  return connections;
}

interface RemoteListener {
  endpoint: string;
  host: string;
  port: number;
  resetConnections(): number;
  close(): Promise<void>;
}

/** Which request kinds a read-only device credential may use; everything else is denied. */
const READ_ONLY_KINDS = new Set([
  "core.ping",
  "core.health",
  "core.activity",
  "core.browsers",
  "core.signin-capabilities",
  "core.tool.list",
]);

/**
 * The opt-in remote Core endpoint. Every request fails closed without the bearer token; any
 * Origin header is refused (native clients only); a direct peer must name the bound host, while
 * a loopback peer is the trusted local proxy path (for example Tailscale Serve). After the
 * upgrade the server sends a one-time `core.invite` session token: the bearer authenticates the
 * device, the invite authenticates the session, and the two credentials are never reused.
 */
interface RemoteAccess {
  scope?: RemoteScope;
  status?: number;
  error?: string;
}

function remoteAccessOf(
  request: IncomingMessage,
  config: RemoteListenConfig,
  listenPort: number,
  revoked: ReadonlySet<string>,
): RemoteAccess {
  if (request.headers.origin) return { status: 403, error: "NATIVE_CLIENT_REQUIRED" };
  if (
    !hostAllowed(request.headers.host, config.host, listenPort, request.socket.remoteAddress, {
      strict: config.strictHost === true,
    })
  )
    return { status: 403, error: "HOST_NOT_ALLOWED" };
  const scope = bearerScope(request.headers.authorization, config.token, config.readToken, revoked);
  if (!scope) return { status: 401, error: "AUTHENTICATION_FAILED" };
  return { scope };
}

async function startRemoteListener(
  config: RemoteListenConfig,
  deps: CoreDeps,
  directory: string,
  activity: () => ActivityCounts,
  extras: CoreRouteExtras,
): Promise<RemoteListener> {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
  });
  let listenPort = config.port;
  const scopes = new WeakMap<object, RemoteScope>();
  const revoked = loadRemoteRevocations(directory);
  installRemoteRevoke(extras, directory, config, revoked, wss);
  wss.on("connection", (socket, request) => {
    const scope = scopes.get(request) ?? "full";
    const invite = randomBytes(32).toString("base64url");
    socket.send(JSON.stringify({ kind: "core.invite", token: invite }));
    authenticate(
      socket,
      invite,
      deps,
      directory,
      activity,
      {
        scope,
        remoteDevice: true,
        ...(config.profiles ? { allowedProfiles: config.profiles } : {}),
      },
      extras,
    );
  });
  const http = createServer((request, response) => {
    const access = remoteAccessOf(request, config, listenPort, revoked);
    if (!access.scope) {
      writeRemoteReply(response, access.status ?? 401, access.error ?? "AUTHENTICATION_FAILED");
      return;
    }
    writeRemoteReply(response, 404, "NOT_FOUND");
  });
  http.on("upgrade", (request, socket, head) => {
    if (upgradePath(request) !== "/core/v1") {
      rejectUpgrade(socket, 404, "NOT_FOUND");
      return;
    }
    const access = remoteAccessOf(request, config, listenPort, revoked);
    if (!access.scope) {
      rejectUpgrade(socket, access.status ?? 401, access.error ?? "AUTHENTICATION_FAILED");
      return;
    }
    scopes.set(request, access.scope);
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    http.once("error", rejectListen);
    http.listen(config.port, config.host, () => {
      http.off("error", rejectListen);
      resolveListen();
    });
  });
  const address = http.address();
  if (!address || typeof address === "string") {
    http.close();
    wss.close();
    throw new Error("Remote core endpoint unavailable");
  }
  listenPort = address.port;
  const urlHost = config.host.includes(":") ? `[${config.host}]` : config.host;
  const endpoint = `ws://${urlHost}:${address.port}/core/v1`;
  const connectionPath = join(directory, "remote-connection.json");
  try {
    await writeFile(
      connectionPath + ".tmp",
      JSON.stringify({ endpoint, host: config.host, port: address.port, pid: process.pid }),
      { mode: 0o600 },
    );
    await rename(connectionPath + ".tmp", connectionPath);
  } catch (error) {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    wss.close();
    throw error;
  }
  return {
    endpoint,
    host: config.host,
    port: address.port,
    resetConnections: () => terminateClients(wss.clients),
    close: async () => {
      if (extras.remoteRevoke) extras.remoteRevoke = undefined;
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    },
  };
}

/** Installs the server-side revocation hook on the remote listener's route extras. */
function installRemoteRevoke(
  extras: CoreRouteExtras,
  directory: string,
  config: RemoteListenConfig,
  revoked: Set<string>,
  wss: WebSocketServer,
): void {
  extras.remoteRevoke = remoteRevokeTarget({
    directory,
    tokens: [config.token, ...(config.readToken ? [config.readToken] : [])],
    revoked,
    terminate: (except) => terminateClients([...wss.clients].filter((client) => client !== except)),
  });
}

/** Which device credential the bearer matched: full, read-only, or none (fail closed). */
function bearerScope(
  header: string | undefined,
  fullToken: string,
  readToken: string | undefined,
  revoked: ReadonlySet<string> = new Set(),
): RemoteScope | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return undefined;
  const presented = match[1] ?? "";
  if (revoked.has(tokenDigest(presented))) return undefined;
  if (tokensEqual(fullToken, presented)) return "full";
  if (readToken !== undefined && tokensEqual(readToken, presented)) return "read";
  return undefined;
}

function rejectUpgrade(
  socket: { write(chunk: string): unknown; destroy(): unknown },
  status: number,
  error: string,
): void {
  const body = JSON.stringify({ error });
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Not Found";
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Content-Type: application/json; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "Connection: close\r\n\r\n" +
      body,
  );
  socket.destroy();
}

interface AuthenticateOptions {
  /** What this connection's device credential may do; enforced on every routed request. */
  scope?: RemoteScope;
  /** Server-side profile allowlist for this remote connection (empty = unrestricted). */
  allowedProfiles?: readonly string[];
  remoteDevice?: boolean;
}

function authenticate(
  socket: WebSocket,
  token: string,
  deps: CoreDeps,
  directory: string,
  activity: () => ActivityCounts,
  options: AuthenticateOptions = {},
  extras: CoreRouteExtras = {},
): void {
  const scope = options.scope ?? "full";
  const allowedProfiles = options.allowedProfiles;
  const timer = setTimeout(() => socket.close(1008, "AUTHENTICATION_TIMEOUT"), 3000);
  socket.once("close", () => clearTimeout(timer));
  const onMessage = (data: Buffer | string, binary: boolean): void => {
    let candidate: unknown;
    try {
      candidate = JSON.parse(data.toString()) as unknown;
    } catch {
      socket.off("message", onMessage);
      clearTimeout(timer);
      socket.close(1008, "INVALID_HELLO");
      return;
    }
    if (handleCorePing(socket, candidate)) return;
    socket.off("message", onMessage);
    clearTimeout(timer);
    const hello = CoreHelloSchema.safeParse(candidate);
    if (binary || !hello.success || !equalToken(token, hello.data.token))
      return socket.close(1008, "AUTHENTICATION_FAILED");
    const version = hello.data.protocolVersion;
    if (
      version.major !== SUPPORTED_PROTOCOL_VERSION.major ||
      version.minor > SUPPORTED_PROTOCOL_VERSION.minor
    )
      // Name the daemon's version in the close reason so an older CLI can say what to update.
      return socket.close(
        1008,
        `UPDATE_REQUIRED:${SUPPORTED_PROTOCOL_VERSION.major}.${SUPPORTED_PROTOCOL_VERSION.minor}`,
      );
    watchSocketHealth(socket);
    // A killed local CLI can leave its socket half-open: watch its pid only for same-host clients.
    // A remote device's pid belongs to another machine and would fail ESRCH on this host after 2s.
    if (!options.remoteDevice) watchClientSocket(socket, hello.data.clientPid);
    socket.send(
      JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION }),
    );
    if (scope === "full") {
      webAuthnRelay.registerClient(socket);
      socket.once("close", () => webAuthnRelay.clientClosed(socket));
    }
    socket.on("message", (data: Buffer | string, binary: boolean) => {
      if (binary) return;
      let candidate: unknown;
      try {
        candidate = JSON.parse(data.toString()) as unknown;
      } catch {
        return;
      }
      routeAuthenticated(
        socket,
        candidate,
        deps,
        directory,
        activity,
        scope,
        extras,
        allowedProfiles,
        options.remoteDevice === true,
      );
    });
  };
  socket.on("message", onMessage);
}

/** Request kinds whose reply kind is not simply `<kind>.result`. */
const SCOPE_DENIED_REPLY_KINDS: Record<string, string> = {
  "core.browser.run": "core.browser.result",
  "core.tool.call": "core.tool.result",
  "core.tool.cancel": "core.tool.result",
  "core.chat.pin": "core.chat.pinned",
  "core.model.complete": "core.model.result",
};

/** Refuses a request a limited device credential may not run, in the request's reply shape. */
function replyScopeDenied(socket: WebSocket, candidate: unknown): void {
  if (!candidate || typeof candidate !== "object") return;
  const { kind, requestId } = candidate as { kind?: unknown; requestId?: unknown };
  if (typeof kind !== "string" || typeof requestId !== "string") return;
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify({
      kind: SCOPE_DENIED_REPLY_KINDS[kind] ?? `${kind}.result`,
      requestId,
      error:
        "SCOPE_DENIED: this device token is read-only; use the daemon's full token to run browser or tool actions.",
      isError: true,
    }),
  );
}

function routeAuthenticated(
  socket: WebSocket,
  candidate: unknown,
  deps: CoreDeps,
  directory: string,
  activity: () => ActivityCounts,
  scope: RemoteScope = "full",
  extras: CoreRouteExtras = {},
  allowedProfiles?: readonly string[],
  remoteDevice = false,
): boolean {
  const browser = deps.browserControl;
  if (scope !== "full") {
    const kind =
      candidate && typeof candidate === "object"
        ? (candidate as { kind?: unknown }).kind
        : undefined;
    if (typeof kind === "string" && !READ_ONLY_KINDS.has(kind)) {
      replyScopeDenied(socket, candidate);
      return true;
    }
  }
  const guarded = guardCoreProfile(socket, candidate, allowedProfiles);
  if (guarded.handled) return true;
  candidate = guarded.candidate;
  const routes = [
    () => handleCoreSigninCapabilities(socket, candidate, browser),
    () => handleCoreRemoteRevoke(socket, candidate, extras),
    () => webAuthnRelay.handleClientFrame(socket, candidate),
    () => handleCoreSiteAccount(socket, candidate, browser, directory),
    () => handleCoreApprovals(socket, candidate, extras.approvals),
    () => handleCorePatches(socket, candidate, directory),
    () => handleCoreTriggers(socket, candidate, directory),
    () => handleCoreSites(socket, candidate),
    () => handleCoreActivity(socket, candidate, activity),
    () => handleWaitingMessage(socket, candidate, deps.waiting),
    () => handleSettings(socket, candidate, browser, directory),
    () => handleCoreFilm(socket, candidate, () => browser.executorSockets()),
    () => handleCoreLive(socket, candidate),
    () => handleCoreHandoff(socket, candidate, browser.tabHandoffs()),
    () => handleCorePair(socket, candidate, extras.pairing),
    () =>
      handleCoreCarryover(
        socket,
        candidate,
        coreCarryoverDeps({
          browser,
          directory,
          hostName: extras.hostName ?? hostIdentity(),
          // External Core carryover accepts only a real /approvals HumanRequest id; a
          // viewer-only one-tap link or browser.handoff auth-card id is rejected loudly instead
          // of registering a proposal into an empty approvals page. Unified auth cards approve
          // through their own single human click and use their internal adapter.
          ...(deps.waiting ? { waiting: deps.waiting } : {}),
          ...(allowedProfiles ? { allowedProfiles } : {}),
        }),
      ),
    () =>
      handleCoreTabReceive(socket, candidate, browser, directory, deps.mcpBridge, allowedProfiles),
    () => handleBrowserRun(socket, candidate, browser, directory, deps.mcpBridge, remoteDevice),
    () => handleCdpRequest(socket, candidate, browser, directory),
    () => handleBlockedSites(socket, candidate, browser),
    () => handleBrowsers(socket, candidate, browser, directory),
    () => handleChatPin(socket, candidate, browser, directory),
    () => handleCorePing(socket, candidate),
    () => handleCoreHealth(socket, candidate, browser, coreReliabilityFields),
    () =>
      handleToolRequest(
        socket,
        candidate,
        deps,
        directory,
        (session, name, expectedId) =>
          pin(browser, directory, sessionChatId("external", session), name, expectedId),
        remoteDevice,
      ),
  ];
  return routes.some((route) => route());
}

function equalToken(expected: string, actual: string): boolean {
  return tokensEqual(expected, actual);
}
