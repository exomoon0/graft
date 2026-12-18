// browserkit service worker: connects this browser to the local bridge as a browser
// executor, so any agent talking to the bridge (CLI or MCP) can run browser_code here.
import {
  AuthHelloSchema,
  BrowserExecutorHeartbeatReplySchema,
  BrowserInventoryReplySchema,
  NativeBootstrapRequestSchema,
  NativeBootstrapResponseSchema,
  ENGINE_PROTOCOL_VERSION,
} from "@browserkit/protocol";
import {
  authenticate,
  configureEngine,
  getBrowserIdentity,
  handleBrowserCodeMessage,
  handleBrowserExecutorMessage,
  hostErrorCode,
  installBoosts,
  installBrowserPopupGuard,
  installEngineListeners,
  disconnectSnapshot,
  installNativeStartup,
  noteLinkUp,
  reconnectNow,
  releaseBrowserExecutor,
  resetRealm,
  scheduleExecutorReconnect,
  startExecutorHeartbeat,
  synchronizeBrowserInventory,
  type BrowserIdentity,
} from "@browserkit/engine";
import { listenToCompanions } from "./companion.js";
import {
  WebAuthnProxyManager,
  WEBAUTHN_PROXY_KEY,
  webAuthnProxyOptIn,
  type WebAuthnProxySender,
} from "@browserkit/engine/native-browser-webauthn-proxy";

const NATIVE_HOST = "com.browserkit.bridge";

const webAuthnProxy = new WebAuthnProxyManager();
let webAuthnSocket: WebSocket | undefined;

async function syncWebAuthnProxy(connection?: Connection): Promise<void> {
  const enabled = await webAuthnProxyOptIn();
  const socket = connection?.socket ?? webAuthnSocket;
  const sender: WebAuthnProxySender | undefined =
    socket?.readyState === WebSocket.OPEN
      ? (frame) => {
          if (socket.readyState !== WebSocket.OPEN) return false;
          socket.send(JSON.stringify(frame));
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

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || changes[WEBAUTHN_PROXY_KEY] === undefined) return;
  void syncWebAuthnProxy().catch(() => undefined);
});

listenToCompanions();

interface Connection extends BrowserIdentity {
  socket: WebSocket;
  heartbeatTimer?: number;
}

let connection: Connection | undefined;
let connecting: Promise<Connection> | undefined;

configureEngine({
  controllingTitle: (session) => "An agent is controlling this tab · " + session.slice(0, 8),
  idleTitle: "browserkit",
  notificationIcon: "icon-128.png",
  // Every browserkit caller is outside a chat UI (CLI, MCP, bridge sessions): bulk work.
  defaultSpace: () => "window",
});
installEngineListeners();
void chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
// Saved boosts (browser.boosts) apply in every tab.
installBoosts();
installNativeStartup(ensureConnection, () => scheduleExecutorReconnect(ensureConnection));
// Status for the toolbar popup and the welcome page. Opening the popup is a user asking for
// the link, so that path retries immediately instead of waiting out the backoff timer; the
// welcome page polls quietly and keeps the plain check. Either way the reply carries the
// disconnect snapshot so the popup can say when the red badge is showing.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.kind !== "bue.status") return;
  const fromPopup = sender.url?.endsWith("popup.html") === true;
  const attempt = fromPopup ? reconnectNow(ensureConnection) : ensureConnection();
  void attempt.then(
    () => reply({ connected: true, ...disconnectSnapshot() }),
    (error: unknown) => reply({ connected: false, error: String(error), ...disconnectSnapshot() }),
  );
  return true;
});
// With a popup set on the action, a toolbar click opens the popup (and the status ask above
// retries at once), so this listener is only a fallback if the popup is ever removed. It opens
// nothing itself: no window or tab appears unless the user clicked.
chrome.action.onClicked.addListener(() => {
  void reconnectNow(ensureConnection).catch(() => undefined);
});
// The first install opens a page that says what this is and the one command that sets it up.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install") return;
  void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") }).catch(() => undefined);
});

function ensureConnection(): Promise<Connection> {
  if (connection?.socket.readyState === WebSocket.OPEN) return Promise.resolve(connection);
  connecting ??= connect().finally(() => {
    connecting = undefined;
  });
  return connecting;
}

async function connect(): Promise<Connection> {
  const identity = await getBrowserIdentity();
  const bootstrap = await sendNativeBootstrap(identity);
  const socket = new WebSocket(bootstrap.endpoint);
  const reply = await authenticate(
    socket,
    AuthHelloSchema.parse({
      kind: "auth.hello",
      protocolVersion: ENGINE_PROTOCOL_VERSION,
      role: "extension-executor",
      ...identity,
      connectionGrant: bootstrap.connectionGrant,
    }),
  );
  if (!reply || reply.kind !== "auth.ready" || reply.role !== "extension-executor")
    throw new Error(reply?.kind === "auth.rejected" ? reply.code : "CONNECTION_TIMEOUT");
  const current: Connection = { ...identity, socket };
  noteLinkUp();
  socket.addEventListener("message", (event) => onMessage(current, event.data));
  socket.addEventListener("close", () => drop(current), { once: true });
  connection = current;
  webAuthnSocket = socket;
  void syncWebAuthnProxy(current).catch(() => undefined);
  current.heartbeatTimer = startExecutorHeartbeat(socket, identity);
  void synchronizeBrowserInventory(socket, identity)
    .then(() => installBrowserPopupGuard(socket))
    .catch(() => socket.close(4001, "Inventory sync failed"));
  return current;
}

async function sendNativeBootstrap(identity: BrowserIdentity) {
  const request = NativeBootstrapRequestSchema.parse({
    kind: "native.bootstrap",
    protocolVersion: ENGINE_PROTOCOL_VERSION,
    ...identity,
  });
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
  if (result.error) throw new Error(hostErrorCode(result.error));
  const parsed = NativeBootstrapResponseSchema.safeParse(result.response);
  if (!parsed.success) throw new Error("BOOTSTRAP_UNAVAILABLE");
  if (!parsed.data.ok) throw new Error(parsed.data.code);
  return parsed.data;
}

function onMessage(current: Connection, data: unknown): void {
  let candidate: unknown;
  try {
    candidate = JSON.parse(String(data)) as unknown;
  } catch {
    current.socket.close(4002, "Invalid bridge message");
    return;
  }
  const arrival = candidate as { kind?: unknown; cellId?: unknown } | null;
  if (arrival?.kind === "browser.code.run" && typeof arrival.cellId === "string")
    current.socket.send(
      JSON.stringify({
        kind: "browser.code.progress",
        cellId: arrival.cellId,
        steps: [],
        stage: "received",
      }),
    );
  if (webAuthnProxy.handleResult(candidate)) return;
  if (BrowserExecutorHeartbeatReplySchema.safeParse(candidate).success) return;
  if (BrowserInventoryReplySchema.safeParse(candidate).success) return;
  if (handleBrowserCodeMessage(current, current.socket, candidate)) return;
  const release = candidate as { kind?: unknown; chatId?: unknown; reset?: unknown } | null;
  if (release?.kind === "browser.release" && release.reset === true)
    void resetRealm(String(release.chatId));
  handleBrowserExecutorMessage(current, current.socket, candidate);
}

function drop(current: Connection): void {
  if (current.heartbeatTimer !== undefined) globalThis.clearInterval(current.heartbeatTimer);
  if (connection !== current) return;
  webAuthnProxy.disconnect();
  webAuthnSocket = undefined;
  releaseBrowserExecutor();
  connection = undefined;
  scheduleExecutorReconnect(ensureConnection);
}
