import { askCore, handleCompanionResult, listenToCompanions } from "./companion-requests.js";
import { PERMISSION_MODE_KEY } from "@graft/protocol";
import { authenticate } from "@browserkit/engine/native-authenticate";
import { configureEngine } from "@browserkit/engine/engine-config";
import { registerSetting } from "@browserkit/engine/native-browser-settings";
import { installBoosts } from "@browserkit/engine/native-browser-boosts";
import { installEngineListeners } from "@browserkit/engine/native-engine-install";
import {
  AGENT_IN_FRONT_KEY,
  BACKGROUND_MODE_KEY,
  HIDE_AGENT_CURSOR_KEY,
  NOTIFICATION_EVENTS_KEY,
  RECORD_AGENT_TABS_KEY,
  readAgentFlag,
} from "./agent-tab-view.js";
import { backgroundModeFromStored } from "@browserkit/engine/native-browser-focus";
import { installWebNotifications } from "./page-tools/web-notifications-worker.js";
import { handleTriggerSync, installTriggerEvents } from "./trigger-worker.js";
import { handleSettingsMessage } from "./native-worker-settings.js";
import { handleBlockedSitesMessage } from "./native-worker-blocked-sites.js";
import { handlePasswordSavingMessage } from "./native-worker-password-saving.js";
import { migrateLegacyChromeStorage } from "@browserkit/engine/legacy-storage-migration";
import {
  installNativeStartup,
  logNativeLink,
  noteExecutorConnected,
  scheduleExecutorReconnect,
  startExecutorHeartbeat,
} from "@browserkit/engine/native-executor-lifecycle";
import { withConnectionTimeout } from "./connection-timeout.js";
import { installBrowserPopupGuard } from "@browserkit/engine/native-browser-popup";
import { controlledTabIds, stopTabControl } from "@browserkit/engine/native-browser-stop";
import {
  BrowserExecutorHeartbeatReplySchema,
  AuthHelloSchema,
  BrowserInventoryReplySchema,
  NativeBootstrapRequestSchema,
  NativeBootstrapResponseSchema,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { synchronizeBrowserInventory } from "@browserkit/engine/native-inventory-client";
import { handleBrowserExecutorMessage } from "@browserkit/engine/native-browser-executor";
import {
  handleBrowserCodeMessage,
  rebindBrowserCodeSocket,
  resetRealm,
} from "@browserkit/engine/code-runtime-host";
import { clearAgentCursors } from "@browserkit/engine/native-browser-cursor";
import {
  getBrowserIdentity,
  hostErrorCode,
  type BrowserIdentity,
} from "@browserkit/engine/native-worker-identity";
import { extensionBuild } from "./extension-build.js";
import { mayReloadForBuild, noteWorkerStart, type ReloadStorage } from "./self-reload.js";
import { reportLink } from "./link-state.js";
import {
  WebAuthnProxyManager,
  WEBAUTHN_PROXY_KEY,
  webAuthnProxyOptIn,
  type WebAuthnProxySender,
} from "@browserkit/engine/native-browser-webauthn-proxy";

const NATIVE_HOST = "com.graft.native_host";
interface ExecutorConnection extends BrowserIdentity {
  endpoint: string;
  socket: WebSocket;
  heartbeatTimer?: number;
  inventoryReady?: Promise<void>;
}

let executor: ExecutorConnection | undefined;
let connecting: Promise<ExecutorConnection> | undefined;
let linkDownTimer: number | undefined;
/** Parts of the worker that failed to start; pages that can't connect report them. */
const startupFailures: string[] = [];
const webAuthnProxy = new WebAuthnProxyManager();

/** Reads the opt-in flag and attaches/detaches the WebAuthn proxy with the executor link. */
async function syncWebAuthnProxy(connection = executor): Promise<void> {
  const enabled = await webAuthnProxyOptIn();
  const sender: WebAuthnProxySender | undefined =
    connection?.socket.readyState === WebSocket.OPEN
      ? (frame) => {
          if (connection.socket.readyState !== WebSocket.OPEN) return false;
          connection.socket.send(JSON.stringify(frame));
          return true;
        }
      : undefined;
  if (!sender) {
    webAuthnProxy.disconnect();
    await webAuthnProxy.setEnabled(enabled);
    return;
  }
  await webAuthnProxy.setEnabled(enabled, sender);
  await webAuthnProxy.connect(sender);
}

configureEngine({
  controllingTitle: (chatId) => "Graft is controlling this tab · " + chatId,
  idleTitle: "Graft",
  notificationIcon: "completion-icon.png",
  // The shared group is simply "Graft"; a chat's own group carries its title.
  tabGroupTitle: (owner, title) => (owner.startsWith("shared") ? "Graft" : (title ?? "Graft")),
  // Agent tabs show as live thumbnails, never split screen (there is no chat page any more).
  agentView: () => Promise.resolve("thumbnails"),
  agentInFront: () => readAgentFlag(AGENT_IN_FRONT_KEY),
  // Default-on, unlike the flags above: an untouched profile is in background mode.
  backgroundMode: async () =>
    backgroundModeFromStored(
      (
        (await chrome.storage.local.get(BACKGROUND_MODE_KEY).catch(() => ({}))) as Record<
          string,
          unknown
        >
      )[BACKGROUND_MODE_KEY],
    ),
  hideAgentCursor: () => readAgentFlag(HIDE_AGENT_CURSOR_KEY),
  recordAgentTabs: () => readAgentFlag(RECORD_AGENT_TABS_KEY),
  agentGlow: () => Promise.resolve(true),
  agentGlowColor: () => Promise.resolve("#7c5cff"),
  // Read-only permissions refuse every page write, in every tab, for every run.
  pageWritesLocked: async () => {
    const stored = (await chrome.storage.local
      .get(PERMISSION_MODE_KEY)
      .catch(() => ({}))) as Record<string, unknown>;
    return stored[PERMISSION_MODE_KEY] === "read-only";
  },
});
// Graft's own view settings, beside the engine's, for browser.settings() when the user asks.
registerSetting("agentInFront", {
  about: "Open the agent's tabs in front and switch to them as it works (for filming it)",
  values: [true, false],
  read: () => readAgentFlag(AGENT_IN_FRONT_KEY),
  write: (value) => chrome.storage.local.set({ [AGENT_IN_FRONT_KEY]: value === true }),
});
registerSetting("cursor", {
  about: "Show the agent's cursor and caption on the pages it works on",
  values: ["shown", "hidden"],
  read: async () => ((await readAgentFlag(HIDE_AGENT_CURSOR_KEY)) ? "hidden" : "shown"),
  write: (value) => chrome.storage.local.set({ [HIDE_AGENT_CURSOR_KEY]: value === "hidden" }),
});
registerSetting("notificationEvents", {
  about:
    "Send the notifications web pages show to Graft's event log (graft events, notification routines)",
  values: [true, false],
  read: () => readAgentFlag(NOTIFICATION_EVENTS_KEY),
  write: (value) => chrome.storage.local.set({ [NOTIFICATION_EVENTS_KEY]: value === true }),
});
// The worker's own handler is registered before anything else starts: one surface that fails
// to install must not leave the extension unable to answer a page at all.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) =>
  handleRuntimeMessage(request, sender, sendResponse),
);
// Pages that can't connect ask which part of the worker failed to start.
chrome.runtime.onMessage.addListener((request: { kind?: unknown } | null, sender, reply) => {
  if (request?.kind !== "graft.native.health" || sender.id !== chrome.runtime.id) return;
  reply({ startupFailures });
});
attempt("engine listeners", installEngineListeners);
attempt(
  "session storage",
  () => void chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
);
attempt("storage migration", () => void migrateLegacyChromeStorage());
// Saved boosts (browser.boosts) apply in every tab, without Site Boosts installed.
attempt("boosts", () =>
  installBoosts(undefined, {
    // Boost scripts call mapped site APIs (sb.api) through Graft's own site-to-api.
    siteMapper: (site, operation, params) => askCore("siteMapper", { site, operation, params }),
  }),
);
attempt("notification events", () => installWebNotifications());
attempt("trigger events", () => installTriggerEvents());
attempt("webAuthn proxy settings", () => {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || changes[WEBAUTHN_PROXY_KEY] === undefined) return;
    void syncWebAuthnProxy().catch(() => undefined);
  });
  chrome.permissions.onAdded.addListener(() => {
    void syncWebAuthnProxy().catch(() => undefined);
  });
});
attempt("native startup", () =>
  installNativeStartup(ensureExecutor, () => {
    reportLink("reconnecting", "connect failed");
    scheduleExecutorReconnect(ensureExecutor);
  }),
);

function attempt(name: string, install: () => void): void {
  try {
    install();
  } catch (error) {
    startupFailures.push(name);
    console.error("Graft: " + name + " failed to start", error);
  }
}

/**
 * The toolbar popup: are we connected, how many tabs are open, and the approvals inbox link.
 * The popup never talks to the daemon itself; the worker asks over the executor socket.
 */
function handleRuntimeMessage(
  candidate: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean | void {
  const request = candidate as { kind?: unknown; tabId?: unknown } | null;
  if (sender.id !== chrome.runtime.id) return;
  if (request?.kind === "graft.popup.stop") {
    if (
      typeof request.tabId !== "number" ||
      !Number.isSafeInteger(request.tabId) ||
      request.tabId < 0
    ) {
      sendResponse({ ok: false, error: "INVALID_TARGET" });
      return true;
    }
    const tabId = request.tabId;
    void stopTabControl(tabId).then(
      (result) => sendResponse({ ok: true, ...result }),
      (error: unknown) =>
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }
  if (request?.kind !== "graft.popup.status") return;
  void popupStatus().then(sendResponse, () =>
    sendResponse({ connected: false, tabs: 0, approvalsUrl: null, controlled: [] }),
  );
  return true;
}

interface ControlledTabInfo {
  tabId: number;
  title: string;
  url: string;
}

async function controlledTabs(): Promise<ControlledTabInfo[]> {
  const ids = await controlledTabIds().catch(() => [] as number[]);
  const rows: ControlledTabInfo[] = [];
  for (const tabId of ids) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab?.id === undefined) continue;
    rows.push({
      tabId: tab.id,
      title: (tab.title ?? "").slice(0, 120),
      url: (tab.url ?? "").slice(0, 200),
    });
  }
  return rows;
}

async function popupStatus(): Promise<{
  connected: boolean;
  tabs: number;
  approvalsUrl: string | null;
  controlled: ControlledTabInfo[];
}> {
  const tabs = (await chrome.tabs.query({}).catch(() => [])).length;
  const controlled = await controlledTabs();
  const connection = await ensureExecutor().catch(() => undefined);
  if (!connection || connection.socket.readyState !== WebSocket.OPEN)
    return { connected: false, tabs, approvalsUrl: null, controlled };
  return { connected: true, tabs, approvalsUrl: await askApprovalsUrl(connection), controlled };
}

const approvalsWaiters = new Map<string, (url: string | null) => void>();

function askApprovalsUrl(connection: ExecutorConnection): Promise<string | null> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = globalThis.setTimeout(() => {
      approvalsWaiters.delete(requestId);
      resolve(null);
    }, 3_000);
    approvalsWaiters.set(requestId, (url) => {
      globalThis.clearTimeout(timer);
      resolve(url);
    });
    connection.socket.send(JSON.stringify({ kind: "graft.popup.approvals", requestId }));
  });
}

function handlePopupApprovalsResult(candidate: unknown): boolean {
  const reply = candidate as { kind?: unknown; requestId?: unknown; url?: unknown } | null;
  if (reply?.kind !== "graft.popup.approvals.result" || typeof reply.requestId !== "string")
    return false;
  const resolve = approvalsWaiters.get(reply.requestId);
  if (!resolve) return true;
  approvalsWaiters.delete(reply.requestId);
  resolve(typeof reply.url === "string" ? reply.url : null);
  return true;
}

listenToCompanions(async () => (await ensureExecutor()).socket);

async function ensureExecutor(): Promise<ExecutorConnection> {
  if (executor?.socket.readyState === WebSocket.OPEN) return executor;
  if (connecting) return connecting;
  // A hung bootstrap or authentication must not wedge every later page grant.
  connecting = withConnectionTimeout(connectExecutor(), 20_000).finally(() => {
    connecting = undefined;
  });
  return connecting;
}

async function connectExecutor(): Promise<ExecutorConnection> {
  logNativeLink("connect attempt: bootstrapping native host");
  const identity = await withConnectionTimeout(getBrowserIdentity(), 5_000);
  const native = await sendNativeBootstrap(identity);
  const hello = AuthHelloSchema.parse({
    kind: "auth.hello",
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    role: "extension-executor",
    ...identity,
    connectionGrant: native.connectionGrant,
  });
  const socket = new WebSocket(native.endpoint);
  const reply = await authenticate(socket, hello);
  logNativeLink("daemon auth reply", {
    kind: reply?.kind,
    ...(reply && reply.kind === "auth.rejected" ? { code: reply.code } : {}),
  });
  if (!reply || reply.kind !== "auth.ready" || reply.role !== "extension-executor")
    throw new Error(reply?.kind === "auth.rejected" ? reply.code : "CONNECTION_TIMEOUT");

  const connection: ExecutorConnection = {
    ...identity,
    endpoint: native.endpoint,
    socket,
  };
  socket.addEventListener("message", (event) => handleExecutorMessage(connection, event.data));
  socket.addEventListener("close", (event) => dropExecutor(connection, event), { once: true });
  executor = connection;
  noteExecutorConnected();
  rebindBrowserCodeSocket(socket);
  void syncWebAuthnProxy(connection).catch(() => undefined);
  if (linkDownTimer !== undefined) globalThis.clearTimeout(linkDownTimer);
  linkDownTimer = undefined;
  reportLink("up", "connected");
  connection.heartbeatTimer = startExecutorHeartbeat(socket, identity, extensionBuild);
  connection.inventoryReady = synchronizeBrowserInventory(socket, identity).then(() =>
    installBrowserPopupGuard(socket),
  );
  void connection.inventoryReady.catch(() => socket.close(4001, "Inventory sync failed"));
  return connection;
}

async function sendNativeBootstrap(identity: BrowserIdentity) {
  const request = NativeBootstrapRequestSchema.parse({
    kind: "native.bootstrap",
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    ...identity,
  });
  // A host that never answers (slow start, daemon restarting) must not hold the single-flight
  // connection forever; timing out hands it back to the normal reconnect schedule.
  const result = await new Promise<{ response?: unknown; error?: string }>((resolve) => {
    const timer = globalThis.setTimeout(() => resolve({ error: "BOOTSTRAP_TIMEOUT" }), 10_000);
    chrome.runtime.sendNativeMessage(NATIVE_HOST, request, (response) => {
      globalThis.clearTimeout(timer);
      resolve({
        response,
        ...(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : {}),
      });
    });
  });
  if (result.error) {
    // `chrome.runtime.lastError` is the only reason Chrome gives when the native port is gone
    // (host crashed, not installed, worker evicted with the port open). Record it verbatim.
    logNativeLink("native bootstrap failed", { lastError: result.error });
    throw new Error(hostErrorCode(result.error));
  }
  const parsed = NativeBootstrapResponseSchema.safeParse(result.response);
  if (!parsed.success) throw new Error("BOOTSTRAP_UNAVAILABLE");
  if (!parsed.data.ok) throw new Error(parsed.data.code);
  if (parsed.data.expiresAt <= Date.now()) throw new Error("DAEMON_OFFLINE");
  return parsed.data;
}

/** Messages core sends on its own: companion results and the popup's approvals answer. */
function handleCoreMessage(candidate: unknown): boolean {
  return handlePopupApprovalsResult(candidate) || handleCompanionResult(candidate);
}

/** Settings the daemon or CLI sets: agent flags, blocked sites, Chrome's own password saving. */
function handleNativeSettings(candidate: unknown, socket: WebSocket): boolean {
  return (
    handleSettingsMessage(candidate, socket, () => {
      void syncWebAuthnProxy().catch(() => undefined);
    }) ||
    handleBlockedSitesMessage(candidate, socket) ||
    handlePasswordSavingMessage(candidate)
  );
}

const reloadStorage: ReloadStorage = {
  get: (key) => chrome.storage.local.get(key).catch(() => ({})),
  set: (items) => chrome.storage.local.set(items).catch(() => undefined),
  remove: (key) => chrome.storage.local.remove(key).catch(() => undefined),
};
void noteWorkerStart(reloadStorage);

async function reloadForNewBuild(build?: string): Promise<void> {
  if (!(await mayReloadForBuild(reloadStorage, Date.now(), build))) return;
  reportLink("reconnecting", "extension build changed; reloading");
  chrome.runtime.reload();
}

function handleHeartbeatMessage(connection: ExecutorConnection, candidate: unknown): boolean {
  const heartbeat = BrowserExecutorHeartbeatReplySchema.safeParse(candidate);
  if (!heartbeat.success) return false;
  if (
    heartbeat.data.reload === true ||
    (heartbeat.data.build && extensionBuild() && heartbeat.data.build !== extensionBuild())
  ) {
    void reloadForNewBuild(heartbeat.data.build);
    return true;
  }
  if (
    heartbeat.data.clientInstanceId !== connection.clientInstanceId ||
    heartbeat.data.browserRunId !== connection.browserRunId
  )
    connection.socket.close(4003, "Invalid heartbeat acknowledgement");
  return true;
}

/** Tells Core a cell reached the extension, so a deadline can say where it stopped. */
function ackBrowserCodeRun(socket: WebSocket, candidate: unknown): void {
  const arrival = candidate as { kind?: unknown; cellId?: unknown } | null;
  if (arrival?.kind !== "browser.code.run" || typeof arrival.cellId !== "string") return;
  socket.send(
    JSON.stringify({
      kind: "browser.code.progress",
      cellId: arrival.cellId,
      steps: [],
      stage: "received",
    }),
  );
}

/** A daemon-initiated optional frame (`graft.*`) with no handler in this build. */
function isUnknownGraftFrame(candidate: unknown): boolean {
  if (typeof candidate !== "object" || candidate === null) return false;
  const kind = (candidate as { kind?: unknown }).kind;
  return typeof kind === "string" && kind.startsWith("graft.");
}

function handleExecutorMessage(connection: ExecutorConnection, data: unknown): void {
  let candidate: unknown;
  try {
    candidate = JSON.parse(String(data)) as unknown;
  } catch {
    connection.socket.close(4002, "Invalid daemon response");
    return;
  }
  ackBrowserCodeRun(connection.socket, candidate);
  if (webAuthnProxy.handleResult(candidate)) return;
  if (handleCoreMessage(candidate)) return;
  if (handleNativeSettings(candidate, connection.socket)) return;
  if (handleTriggerSync(candidate)) return;
  if (handleHeartbeatMessage(connection, candidate)) return;
  if (BrowserInventoryReplySchema.safeParse(candidate).success) return;
  if (handleBrowserCodeMessage(connection, connection.socket, candidate)) return;
  resetReleasedRealm(candidate);
  if (handleBrowserExecutorMessage(connection, connection.socket, candidate)) return;
  // Defence in depth for upgrade crossings: a daemon-initiated `graft.*` frame this build has no
  // handler for means the daemon is newer than the loaded extension. Reloading (cooldown-bound)
  // brings the current files back; closing 4003 would just strand the link until a manual reload.
  if (isUnknownGraftFrame(candidate)) {
    void reloadForNewBuild();
    return;
  }
  connection.socket.close(4003, "Unsupported daemon response");
}

function dropExecutor(connection: ExecutorConnection, event?: CloseEvent): void {
  if (connection.heartbeatTimer !== undefined) globalThis.clearInterval(connection.heartbeatTimer);
  const reason = event
    ? { code: event.code, reason: event.reason, wasClean: event.wasClean }
    : { code: undefined, reason: "no close event", wasClean: false };
  logNativeLink("native link dropped", { ...reason, wasCurrent: executor === connection });
  if (executor === connection) {
    executor = undefined;
    webAuthnProxy.disconnect();
    // The daemon link is gone: no cell result will rest these tabs, so the extension removes
    // its own cursor and glow now instead of leaving them stranded on the page.
    void clearAgentCursors().catch((error: unknown) =>
      logNativeLink("cursor cleanup on link drop failed", { error: String(error) }),
    );
    reportLink("reconnecting", "browser link closed");
    if (linkDownTimer !== undefined) globalThis.clearTimeout(linkDownTimer);
    linkDownTimer = globalThis.setTimeout(() => {
      linkDownTimer = undefined;
      if (!executor) reportLink("down", "still reconnecting");
    }, 45_000);
    scheduleExecutorReconnect(ensureExecutor);
  }
  for (const [requestId, resolve] of approvalsWaiters) {
    approvalsWaiters.delete(requestId);
    resolve(null);
  }
}

function resetReleasedRealm(candidate: unknown): void {
  const release = candidate as { kind?: unknown; chatId?: unknown; reset?: unknown } | null;
  if (
    release?.kind === "browser.release" &&
    release.reset === true &&
    typeof release.chatId === "string"
  )
    void resetRealm(release.chatId);
}
