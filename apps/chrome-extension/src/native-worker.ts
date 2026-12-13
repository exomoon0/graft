import { askCore, handleCompanionResult, listenToCompanions } from "./companion-requests.js";
import { PERMISSION_MODE_KEY } from "@graft/protocol";
import { authenticate } from "@browserkit/engine/native-authenticate";
import { configureEngine } from "@browserkit/engine/engine-config";
import { registerSetting } from "@browserkit/engine/native-browser-settings";
import { presentBrowserTask } from "@browserkit/engine/native-browser-layout";
import { installBoosts } from "@browserkit/engine/native-browser-boosts";
import { setPreviewVisible } from "@browserkit/engine/native-browser-preview";
import { installManageOnFirstRun } from "./manage-tab.js";
import { installSiteFacts } from "./site-facts-worker.js";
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
import { handleOpenChatMessage } from "./native-worker-open-chat.js";
import { installWebNotifications } from "./page-tools/web-notifications-worker.js";
import { installPageTools } from "./page-tools/page-tools-worker.js";
import { installOrb } from "./orb/orb-worker.js";
import { askInPanel, installOmnibox } from "./omnibox.js";
import { installSiteAnswers } from "./orb/orb-site.js";
import { installBrowseLearning } from "./browse-learning.js";
import { handleSettingsMessage } from "./native-worker-settings.js";
import { handleFilmMessage } from "./native-worker-film.js";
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
import { handleContextPicker } from "./context-picker-handler.js";
import { withConnectionTimeout } from "./connection-timeout.js";
import {
  captureCurrentPage,
  claimBrowserContextSubmit,
  installNativeBrowserContextMenus,
} from "./native-browser-context-menu.js";
import {
  installCoreAttentionBridge,
  handleCoreAttentionMessage,
} from "./completion-notifications.js";
import { installBrowserPopupGuard } from "@browserkit/engine/native-browser-popup";
import {
  BrowserExecutorHeartbeatReplySchema,
  AuthHelloSchema,
  BrowserInventoryReplySchema,
  NativeBootstrapRequestSchema,
  NativeBootstrapResponseSchema,
  PageGrantIssueRequestSchema,
  PageGrantIssueResponseSchema,
  SUPPORTED_PROTOCOL_VERSION,
  type PageGrantIssueResponse,
  type PageGrantScope,
} from "@graft/protocol";
import {
  NativeExtensionRequestSchema,
  NativeOpenChatResponseSchema,
  NativePageGrantResponseSchema,
} from "./native-extension-message.js";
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
  nativeErrorCode,
  sameScope,
  type BrowserIdentity,
} from "@browserkit/engine/native-worker-identity";
import {
  isOpenChatSender,
  isPageScopeAllowed,
  openNativeChat,
  takeNativeInitialSubmit,
} from "./native-worker-tabs.js";
import { extensionBuild } from "./extension-build.js";
import { mayReloadForBuild, noteWorkerStart, type ReloadStorage } from "./self-reload.js";
import { reportLink } from "./link-state.js";

const NATIVE_HOST = "com.graft.native_host";
const GRANT_WAIT_MS = 5000;
interface PendingGrant {
  resolve(response: PageGrantIssueResponse | undefined): void;
  timer: number;
}
interface ExecutorConnection extends BrowserIdentity {
  endpoint: string;
  socket: WebSocket;
  pending: Map<string, PendingGrant>;
  heartbeatTimer?: number;
  inventoryReady?: Promise<void>;
}

let executor: ExecutorConnection | undefined;
let connecting: Promise<ExecutorConnection> | undefined;
let linkDownTimer: number | undefined;
/** Parts of the worker that failed to start; pages that can't connect report them. */
const startupFailures: string[] = [];

configureEngine({
  controllingTitle: (chatId) => "Graft is controlling this tab · " + chatId,
  idleTitle: "Open Graft Chat",
  notificationIcon: "completion-icon.png",
  // The shared group is simply "Graft"; a chat's own group carries its title.
  tabGroupTitle: (owner, title) => (owner.startsWith("shared") ? "Graft" : (title ?? "Graft")),
  // Chats live in the side panel: the agent's tabs show as live thumbnails, never split screen.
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
// "Handle with Graft" on Gmail, Slack and X: the page's pill asks for a chat about this page.
chrome.runtime.onMessage.addListener((request: unknown, sender) => {
  const message = request as { kind?: unknown; url?: unknown; label?: unknown } | null;
  if (message?.kind !== "graft.remix.open" || sender.id !== chrome.runtime.id) return;
  const url = typeof message.url === "string" ? message.url : "";
  if (!/^https?:/i.test(url)) return;
  const label = typeof message.label === "string" ? message.label : "Handle this page with Graft";
  void askInPanel(`${label} (${url})`).catch(() => undefined);
});
// A preview card that scrolled out of view asks its tab's capture loop to pause.
chrome.runtime.onMessage.addListener((request: unknown, sender) => {
  const message = request as {
    kind?: unknown;
    chatId?: unknown;
    tabId?: unknown;
    visible?: unknown;
  } | null;
  if (message?.kind !== "graft.browser.preview.visible" || sender.id !== chrome.runtime.id) return;
  if (typeof message.chatId !== "string" || !Number.isSafeInteger(message.tabId)) return;
  setPreviewVisible(message.chatId, message.tabId as number, message.visible !== false);
});
// A clicked thumbnail on a Chat page opens that agent tab in Split View beside the Chat.
chrome.runtime.onMessage.addListener((request: unknown, sender) => {
  const message = request as { kind?: unknown; chatId?: unknown; tabId?: unknown } | null;
  if (message?.kind !== "graft.browser.expand" || sender.id !== chrome.runtime.id) return;
  if (!sender.url?.startsWith(chrome.runtime.getURL("chat.html"))) return;
  if (typeof message.chatId !== "string" || !Number.isSafeInteger(message.tabId)) return;
  void presentBrowserTask(message.chatId, message.tabId as number, true);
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
attempt(
  "side panel",
  () =>
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined),
);
attempt("context menus", () => installNativeBrowserContextMenus(() => ensureInventoryExecutor()));
attempt("orb", () => installOrb());
attempt("page tools", () => installPageTools(() => ensureInventoryExecutor()));
attempt("notification events", () => installWebNotifications());
attempt("omnibox", () => installOmnibox());
attempt("site answers", () => installSiteAnswers());
attempt("browse learning", () => installBrowseLearning());
attempt("manage tab", () => installManageOnFirstRun());
attempt("site facts", () => installSiteFacts());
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

function handleRuntimeMessage(
  candidate: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean | void {
  if (handleContextPicker(candidate, sender, sendResponse, () => ensureInventoryExecutor()))
    return true;
  const request = NativeExtensionRequestSchema.safeParse(candidate);
  if (!request.success || sender.id !== chrome.runtime.id) return;
  if (request.data.kind === "graft.native.current-page") {
    if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return;
    void captureCurrentPage(() => ensureInventoryExecutor()).then(sendResponse, () =>
      sendResponse(null),
    );
    return true;
  }
  if (request.data.kind === "graft.native.page-grant") {
    void getPageGrant(sender, request.data.pageInstanceId, request.data.scope).then(
      sendResponse,
      (error: unknown) =>
        sendResponse(
          NativePageGrantResponseSchema.parse({ ok: false, code: nativeErrorCode(error) }),
        ),
    );
    return true;
  }
  if (request.data.kind === "graft.native.take-initial-submit") {
    void takeNativeInitialSubmit(sender, request.data.chatId).then(sendResponse);
    return true;
  }
  if (request.data.kind === "graft.native.claim-browser-context-submit") {
    void claimBrowserContextSubmit(sender, request.data.chatId, request.data.invocationId).then(
      sendResponse,
    );
    return true;
  }
  if (request.data.kind !== "graft.native.open-chat" || !isOpenChatSender(sender)) return;
  void openNativeChat(sender, request.data)
    .then(sendResponse)
    .catch(() =>
      sendResponse(NativeOpenChatResponseSchema.parse({ ok: false, code: "TAB_OPEN_FAILED" })),
    );
  return true;
}

async function getPageGrant(
  sender: chrome.runtime.MessageSender,
  pageInstanceId: string,
  scope: PageGrantScope,
): Promise<unknown> {
  if (!isPageScopeAllowed(sender, scope))
    return NativePageGrantResponseSchema.parse({ ok: false, code: "INVALID_SENDER" });
  const connection = await ensureExecutor().catch((error: unknown) => ({
    error: nativeErrorCode(error),
  }));
  if ("error" in connection)
    return NativePageGrantResponseSchema.parse({ ok: false, code: connection.error });

  const requestId = crypto.randomUUID();
  const pending = waitForPageGrant(connection, requestId);
  connection.socket.send(
    JSON.stringify(
      PageGrantIssueRequestSchema.parse({
        kind: "grant.page.issue",
        requestId,
        pageInstanceId,
        scope,
      }),
    ),
  );
  const response = await pending;
  if (!response || !response.ok)
    return NativePageGrantResponseSchema.parse({
      ok: false,
      code: response && !response.ok ? response.code : "CONNECTION_TIMEOUT",
    });
  if (response.pageInstanceId !== pageInstanceId || !sameScope(response.scope, scope))
    return NativePageGrantResponseSchema.parse({ ok: false, code: "BOOTSTRAP_UNAVAILABLE" });
  return NativePageGrantResponseSchema.parse({
    ok: true,
    endpoint: response.endpoint,
    connectionGrant: response.connectionGrant,
    expiresAt: response.expiresAt,
    protocolVersion: response.protocolVersion,
    clientInstanceId: response.clientInstanceId,
    browserRunId: response.browserRunId,
    pageInstanceId: response.pageInstanceId,
    scope: response.scope,
  });
}

function waitForPageGrant(
  connection: ExecutorConnection,
  requestId: string,
): Promise<PageGrantIssueResponse | undefined> {
  return new Promise((resolve) => {
    const timer = globalThis.setTimeout(() => {
      connection.pending.delete(requestId);
      resolve(undefined);
    }, GRANT_WAIT_MS);
    connection.pending.set(requestId, { resolve, timer });
  });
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

async function ensureInventoryExecutor(): Promise<ExecutorConnection> {
  const connection = await ensureExecutor();
  await connection.inventoryReady;
  return connection;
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
    pending: new Map(),
  };
  socket.addEventListener("message", (event) => handleExecutorMessage(connection, event.data));
  socket.addEventListener("close", (event) => dropExecutor(connection, event), { once: true });
  executor = connection;
  noteExecutorConnected();
  rebindBrowserCodeSocket(socket);
  if (linkDownTimer !== undefined) globalThis.clearTimeout(linkDownTimer);
  linkDownTimer = undefined;
  reportLink("up", "connected");
  installCoreAttentionBridge((request) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(request));
  });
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

/** Messages core sends on its own: attention, companion results, chats to open. */
function handleCoreMessage(candidate: unknown, socket: WebSocket): boolean {
  return (
    handleCoreAttentionMessage(candidate) ||
    handleCompanionResult(candidate) ||
    handleOpenChatMessage(candidate, socket)
  );
}

/** Settings the daemon or CLI sets: agent flags, blocked sites, Chrome's own password saving. */
function handleNativeSettings(candidate: unknown, socket: WebSocket): boolean {
  return (
    handleSettingsMessage(candidate, socket) ||
    handleFilmMessage(candidate, socket) ||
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

function handleExecutorMessage(connection: ExecutorConnection, data: unknown): void {
  let candidate: unknown;
  try {
    candidate = JSON.parse(String(data)) as unknown;
  } catch {
    connection.socket.close(4002, "Invalid daemon response");
    return;
  }
  ackBrowserCodeRun(connection.socket, candidate);
  if (handleCoreMessage(candidate, connection.socket)) return;
  if (handleNativeSettings(candidate, connection.socket)) return;
  if (handleHeartbeatMessage(connection, candidate)) return;
  if (BrowserInventoryReplySchema.safeParse(candidate).success) return;
  if (handleBrowserCodeMessage(connection, connection.socket, candidate)) return;
  resetReleasedRealm(candidate);
  if (handleBrowserExecutorMessage(connection, connection.socket, candidate)) return;
  const response = PageGrantIssueResponseSchema.safeParse(candidate);
  if (!response.success) {
    connection.socket.close(4003, "Unsupported daemon response");
    return;
  }
  const pending = connection.pending.get(response.data.requestId);
  if (!pending) return;
  connection.pending.delete(response.data.requestId);
  globalThis.clearTimeout(pending.timer);
  pending.resolve(response.data);
}

function dropExecutor(connection: ExecutorConnection, event?: CloseEvent): void {
  if (connection.heartbeatTimer !== undefined) globalThis.clearInterval(connection.heartbeatTimer);
  const reason = event
    ? { code: event.code, reason: event.reason, wasClean: event.wasClean }
    : { code: undefined, reason: "no close event", wasClean: false };
  logNativeLink("native link dropped", { ...reason, wasCurrent: executor === connection });
  if (executor === connection) {
    executor = undefined;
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
  for (const [requestId, pending] of connection.pending) {
    globalThis.clearTimeout(pending.timer);
    pending.resolve(undefined);
    connection.pending.delete(requestId);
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
