import { randomBytes } from "node:crypto";
import { writeFile, rename, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { once } from "node:events";
import {
  CoreHelloSchema,
  CoreToolRequestSchema,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { SqliteChangeSetsStore, SqliteEventLog, type openChatStore } from "@graft/store";
import { WebSocket, WebSocketServer } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import type { ProductionRuntime } from "./production-runtime.js";
import { watchSocketHealth } from "./socket-health.js";
import { watchClientSocket } from "./client-liveness.js";
import type { ApprovalsServer } from "./approvals.js";
import { startApprovalsInbox } from "./approvals-mount.js";
import { registerApprovalsUrl } from "./approvals-url.js";
import { PATCH_DIRECTORY_NAME, startPatchesServer, type PatchesServer } from "./patches-server.js";
import { handleCoreFilm } from "./film-relay.js";
import { handleCoreLive, liveViewCall, liveViews } from "./live-view-route.js";
import { handleCoreHandoff, tabHandoffCall } from "./tab-handoff.js";
import { coreCarryoverDeps, handleCoreCarryover } from "./core-carryover.js";
import { startRemoteViewServer, type RemoteViewServer } from "./remote-view-server.js";
import { wireRequestRecords } from "./request-records.js";
import { useChangeSets, useLiveViews, useTabHandoffs } from "./host-requests.js";
import { handleBlockedSites } from "./core-blocked-sites.js";
import { handleWaitingMessage } from "./core-waiting.js";
import { handleBrowsers, handleChatPin, pin } from "./core-browsers.js";
import { sessionChatId } from "./site-browser.js";
import { handleBrowserRun } from "./core-browser.js";
import { handleCoreTabReceive } from "./remote-tab-send.js";
import { observeTabFacts } from "./site-account-observer.js";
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
  approvalCoreDeps,
  approvalsViewerFor,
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
import { webAuthnRelay } from "./webauthn-proxy-relay.js";
import { handleCoreActivity, idleActivity, type ActivityCounts } from "./daemon-activity.js";
import type { McpBridge } from "./mcp-code-bridge.js";
import { callExternalTool, externalToolDefinitions } from "./external-tools.js";
import {
  EXTERNAL_ROUTINE_TOOL,
  createRoutineScopeChat,
  runExternalRoutine,
} from "./routine-tool.js";
import type { ChatId } from "@graft/domain";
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
  browserControl: BrowserControlService;
  waiting?: AttentionRuntime;
  store: ReturnType<typeof openChatStore>;
  mcpBridge?: McpBridge;
}

export type { ProductionRuntime };
export interface CoreTransportOptions {
  /** Explicit opt-in remote listener. Omitted: the Core endpoint stays 127.0.0.1-only. */
  remote?: RemoteListenConfig | undefined;
}

export interface CoreTransport {
  close(): Promise<void>;
  resetConnections(): number;
  approvalsUrl?: string;
  patchesUrl?: string;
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
  browser
    .tabHandoffs()
    .setPublicUrl(process.env.GRAFT_HANDOFF_PUBLIC_URL ?? process.env.GRAFT_PUBLIC_URL);
  useLiveViews(liveViewCall);
  useTabHandoffs((request) => tabHandoffCall(request, browser.tabHandoffs()));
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
  let remote: Awaited<ReturnType<typeof startRemoteListener>> | undefined;
  try {
    remote = await startRemoteIfConfigured(options.remote, deps, directory, activity, extras);
  } catch (error) {
    await unlink(path).catch(() => undefined);
    server.close();
    throw error;
  }
  const remoteView = await startRemoteViewMount(directory, browser, hostName);
  const offRemotePresence = remoteView ? wireRemoteView(remoteView, browser) : undefined;
  wireRequestRecords(directory, deps.waiting);
  const viewer = approvalsViewerFor(remoteView);
  const approvals = await startApprovalsInbox(directory, browser, deps.waiting, viewer, hostName);
  if (deps.waiting)
    extras.approvals = approvalCoreDeps({
      browser,
      waiting: deps.waiting,
      directory,
      hostName,
      viewer,
      remoteView,
    });
  registerApprovalsUrl(approvals?.url);
  const patches = await startPatchesMount(directory);
  return {
    ...coreTransportLinks(approvals, patches, remote, remoteView),
    resetConnections: () => resetCoreConnections(server.clients, remote, remoteView),
    close: () =>
      closeCoreTransport({
        directory,
        path,
        server,
        browser,
        hygiene,
        changeSets,
        events,
        remote,
        approvals,
        patches,
        remoteView,
        offRemotePresence,
      }),
  };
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
  remoteView: RemoteViewServer | undefined;
  offRemotePresence: (() => void) | undefined;
}

async function closeCoreTransport(cleanup: CoreCleanup): Promise<void> {
  const { directory, path, server, browser, remoteView, offRemotePresence } = cleanup;
  registerApprovalsUrl(undefined);
  await cleanup.remote?.close().catch(() => undefined);
  await unlink(join(directory, "remote-connection.json")).catch(() => undefined);
  await unlink(path).catch(() => undefined);
  await unlink(join(directory, "approvals-connection.json")).catch(() => undefined);
  await unlink(join(directory, `${PATCH_DIRECTORY_NAME}-connection.json`)).catch(() => undefined);
  await unlink(join(directory, "remote-view-connection.json")).catch(() => undefined);
  offRemotePresence?.();
  await remoteView?.close().catch(() => undefined);
  await cleanup.approvals?.close().catch(() => undefined);
  await cleanup.patches?.close().catch(() => undefined);
  // Viewers belong to this daemon: they close with it.
  await liveViews.closeAll();
  webAuthnRelay.close();
  await browser.tabHandoffs().closeAll();
  useChangeSets(undefined);
  useTabHandoffs(undefined);
  clearInterval(cleanup.hygiene);
  appendCoreEvent(cleanup.events, "core.stop", { pid: process.pid });
  cleanup.changeSets.close();
  cleanup.events.close();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function wireRemoteView(remoteView: RemoteViewServer, browser: BrowserControlService): () => void {
  return browser.remoteViewLink().onBrowserPresence((clientId, connected) => {
    if (connected) remoteView.hub.browserReconnected(clientId);
    else remoteView.hub.browserDisconnected(clientId);
  });
}

/**
 * The interactive remote-view route: loopback-only by default, gated by a scoped bearer token
 * (from the remote config environment or generated per daemon) exchanged for short-lived signed
 * session tokens. Its link and primary token are left in an owner-only connection file.
 */
async function startRemoteViewMount(
  directory: string,
  browser: BrowserControlService,
  hostName: string,
): Promise<RemoteViewServer | undefined> {
  const link = browser.remoteViewLink();
  const remoteView = await startRemoteViewServer({
    cdp: link.remoteViewChannel(),
    resolveTarget: (tabId, browserId) => link.resolveRemoteViewTab(tabId, browserId),
    listTabs: (browserId) => link.remoteViewTabs(browserId),
    gate: browser.tabHandoffs().gate,
    directory,
    hostName,
    observe: (session, lease) =>
      observeTabFacts(browser, directory, {
        tabId: lease.tabId,
        profile: lease.clientInstanceId,
      }),
  }).catch(() => undefined);
  if (!remoteView) return undefined;
  const connectionPath = join(directory, "remote-view-connection.json");
  await writeFile(
    connectionPath + ".tmp",
    JSON.stringify({
      url: remoteView.url,
      origin: remoteView.origin,
      port: remoteView.port,
      token: remoteView.bearerTokens[0] ?? "",
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(connectionPath + ".tmp", connectionPath))
    .catch(() => undefined);
  return remoteView;
}

/**
 * The patches mount rides this daemon like the approvals inbox: a loopback-only static server
 * for `<dataDir>/patches/<slug>/`, its base link left beside the core connection file (0600).
 */
async function startPatchesMount(directory: string): Promise<PatchesServer | undefined> {
  const patches = await startPatchesServer({ dataDirectory: directory }).catch(() => undefined);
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
): RemoteAccess {
  if (request.headers.origin) return { status: 403, error: "NATIVE_CLIENT_REQUIRED" };
  if (
    !hostAllowed(request.headers.host, config.host, listenPort, request.socket.remoteAddress, {
      strict: config.strictHost === true,
    })
  )
    return { status: 403, error: "HOST_NOT_ALLOWED" };
  const scope = bearerScope(request.headers.authorization, config.token, config.readToken);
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
        ...(config.profiles ? { allowedProfiles: config.profiles } : {}),
      },
      extras,
    );
  });
  const http = createServer((request, response) => {
    const access = remoteAccessOf(request, config, listenPort);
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
    const access = remoteAccessOf(request, config, listenPort);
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
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    },
  };
}

/** Which device credential the bearer matched: full, read-only, or none (fail closed). */
function bearerScope(
  header: string | undefined,
  fullToken: string,
  readToken: string | undefined,
): RemoteScope | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return undefined;
  const presented = match[1] ?? "";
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
    // A killed CLI can leave its socket half-open: its work stops when its pid is gone too.
    watchClientSocket(socket, hello.data.clientPid);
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
    () =>
      handleCoreCarryover(
        socket,
        candidate,
        coreCarryoverDeps({
          browser,
          directory,
          hostName: extras.hostName ?? hostIdentity(),
          ...(deps.waiting ? { waiting: deps.waiting } : {}),
          ...(allowedProfiles ? { allowedProfiles } : {}),
        }),
      ),
    () =>
      handleCoreTabReceive(socket, candidate, browser, directory, deps.mcpBridge, allowedProfiles),
    () => handleBrowserRun(socket, candidate, browser, directory, deps.mcpBridge),
    () => handleCdpRequest(socket, candidate, browser, directory),
    () => handleBlockedSites(socket, candidate, browser),
    () => handleBrowsers(socket, candidate, browser, directory),
    () => handleChatPin(socket, candidate, browser, directory),
    () => handleCorePing(socket, candidate),
    () => handleCoreHealth(socket, candidate, browser, coreReliabilityFields),
    () =>
      handleToolRequest(socket, candidate, deps, directory, (session, name, expectedId) =>
        pin(browser, directory, sessionChatId("external", session), name, expectedId),
      ),
  ];
  return routes.some((route) => route());
}

/** External tool calls still running, by request id, so a core.tool.cancel can stop one. */
const runningTools = new Map<string, AbortController>();

interface RunningTool {
  requestId: string;
  controller: AbortController;
}

/** A socket's running tools, aborted when it closes: a gone client must not keep driving Chrome. */
const toolsBySocket = new WeakMap<WebSocket, Set<RunningTool>>();

function trackTool(socket: WebSocket, requestId: string, controller: AbortController): () => void {
  let running = toolsBySocket.get(socket);
  if (!running) {
    const set = new Set<RunningTool>();
    running = set;
    toolsBySocket.set(socket, set);
    socket.once("close", () => {
      for (const tool of set) tool.controller.abort();
      set.clear();
    });
  }
  const entry = { requestId, controller };
  running.add(entry);
  runningTools.set(requestId, controller);
  return () => {
    running?.delete(entry);
    runningTools.delete(requestId);
  };
}

/**
 * The outside tools for agents beyond Graft: the slim browser tools (browser_code, browser_tabs,
 * browser_context, crawl, site_mapper) and the watcher routine tool, listed or called in a named
 * session. There are no chat tools to list any more.
 */
export function handleToolRequest(
  socket: WebSocket,
  candidate: unknown,
  deps: CoreDeps,
  directory: string,
  pinSession: (session: string, browser: string, expectedId?: string) => Promise<void>,
): boolean {
  const request = CoreToolRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId } = request.data;
  const send = (body: Record<string, unknown>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ kind: "core.tool.result", requestId, ...body }));
  };
  if (request.data.kind === "core.tool.list") {
    send({ tools: [...externalToolDefinitions(), EXTERNAL_ROUTINE_TOOL] });
    return true;
  }
  if (request.data.kind === "core.tool.cancel") {
    runningTools.get(requestId)?.abort();
    return true;
  }
  const { tool, session, browser, browserId, arguments: input } = request.data;
  const selector = browser ?? browserId;
  const scopedSession = browserId ? session + "\u0000" + browserId : session;
  const controller = new AbortController();
  const done = trackTool(socket, requestId, controller);
  (selector ? pinSession(scopedSession, selector, browserId) : Promise.resolve())
    .then(() => callTool(deps, directory, tool, scopedSession, input, controller.signal))
    .finally(done)
    .then(
      (result) => send(result),
      (error: unknown) =>
        send({
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        }),
    );
  return true;
}

async function callTool(
  deps: CoreDeps,
  directory: string,
  tool: string,
  session: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ content: unknown[]; isError: boolean }> {
  if (tool === EXTERNAL_ROUTINE_TOOL.name) {
    const value = await runExternalRoutine({
      store: deps.store,
      createChat: async (title, origin) =>
        createRoutineScopeChat(deps.store, directory, title, origin),
      getChat: (chatId) => deps.store.getChat(chatId),
      resolveBrowser: (name, chatId) =>
        resolveNamedBrowser(deps.browserControl, directory, name, chatId),
      session,
      args: input,
    });
    return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }], isError: false };
  }
  return callExternalTool(
    {
      browser: deps.browserControl,
      dataDirectory: directory,
      ...(deps.mcpBridge ? { mcpBridge: deps.mcpBridge } : {}),
    },
    tool,
    session,
    input,
    signal,
  );
}

async function resolveNamedBrowser(
  browser: BrowserControlService,
  directory: string,
  name: string,
  chatId: ChatId,
): Promise<string> {
  await pin(browser, directory, chatId, name);
  const id = browser.browserOf(chatId);
  if (!id) throw new Error(`No connected browser is named ${name}.`);
  return id;
}

function equalToken(expected: string, actual: string): boolean {
  return tokensEqual(expected, actual);
}
