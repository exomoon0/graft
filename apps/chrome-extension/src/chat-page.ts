import { framedByExtension } from "./extension-frame.js";
import { installLinkBanner } from "./link-banner.js";
import { connectionSingleFlight } from "./connection-single-flight.js";
import { installBrowserPreview } from "./chat-browser-preview.js";
import { mirrorAgentTabView } from "./agent-tab-view.js";
import { installHandoffBridge } from "./chat-handoff-bridge.js";
import { connectSidebarCatalog } from "./sidebar-catalog-connection.js";
import { ensurePanelContext } from "./panel-prompt-handoff.js";
import { observeChatTabStatus } from "./chat-tab-status.js";
import { subscribeSavedChat } from "./chat-subscribe-client.js";
import "./project-bridge.js";
import { installFileOpenLinks } from "./file-open-launch.js";
import { openNewChat } from "./new-chat-navigation.js";
import { createElement } from "react";
import { createToolImageLoader, createWorkspaceImageLoader } from "./tool-image-client.js";
import {
  type ChatViewSnapshotDto,
  type DaemonUiResponse,
  DaemonUiRequestSchema,
} from "@graft/protocol";
import {
  ChatSurface,
  invokePiCommand,
  logApiWrites,
  mountGraftUi,
  TranscriptModel,
  UI_BUILTIN_COMMANDS,
  WRONG_FOLLOW_UP,
  PARKED_EVENT,
  parkChat,
  parkedChat,
  unparkChat,
  type AnswerOffer,
} from "@graft/ui";
import {
  latestAnswerText,
  reportWrongInput,
  sendAnswerOffer,
  sendAnswerText,
} from "./answer-offer.js";
import type { UiClient } from "./ui-client-core.js";
import { connectPage, connectionErrorMessage, openExtensionChat } from "./ui-connection.js";
import { submitInitialPrompt } from "./chat-initial-submit.js";
import { ChatSidebarController } from "./chat-sidebar-controller.js";
import { watchChatRunState, type ChatRunState } from "./chat-run-state.js";
import { ChatComposerController } from "./chat-composer-controller.js";
import { receiveAreaCaptures } from "./page-tools/area-capture-inbox.js";
import {
  readChatContext,
  removeChatContext,
  subscribeChatContextDraft,
  updateContextStatus,
} from "./browser-context-storage.js";
import { createBrowserContextDraftHandler } from "./chat-browser-context-draft.js";
import { watchContextSite } from "./context-site-watch.js";
import {
  chatPageErrorMessage as errorMessage,
  createChatPageCloser,
  initializeChatPage,
  initialChatConnection,
  reconnectChat,
} from "./chat-page-lifecycle.js";
import { ChatResourcesController } from "./chat-resources-controller.js";
import { initializeChatPreferences } from "./chat-preferences.js";
import { ChatPiUiController } from "./chat-pi-ui-controller.js";
if (!framedByExtension()) {
  document.documentElement.replaceChildren();
  throw new Error("Graft chat cannot be framed by this page.");
}

// Chatting lives in the Side Panel. A full-page chat URL (an old bookmark, a CLI run) is sent
// there instead of drawing the old full-window layout; --typed keeps the capture page.
const pageParams = new URLSearchParams(location.search);
if (pageParams.get("host") !== "panel" && pageParams.get("capture") !== "1") {
  const panel = new URL("sidepanel.html", location.href);
  const wanted = pageParams.get("chatId");
  if (wanted) panel.searchParams.set("chatId", wanted);
  location.replace(panel);
  throw new Error("Graft chat lives in the side panel.");
}

const { root, chatId, initialDisplay } = initializeChatPage();
installBrowserPreview(chatId);
mirrorAgentTabView();
installHandoffBridge();
// The engine says when the user takes a tab over; the chat says so instead of looking stuck.
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!message || typeof message !== "object") return;
  const {
    kind,
    tabId,
    control,
    chatId: tabChatId,
  } = message as {
    kind?: string;
    tabId?: number;
    control?: string;
    chatId?: string;
  };
  if (kind !== "browserkit.control") return;
  if (tabChatId && tabChatId !== chatId) return;
  userControl = control === "user" && typeof tabId === "number" ? { tabId } : null;
  render();
});
// graft run --typed: the worker asks this page to type the prompt into its composer on camera.
chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  const request = message as { kind?: string; chatId?: string; text?: unknown } | null;
  if (request?.kind !== "graft.chat.type" || request.chatId !== chatId) return;
  if (typeof request.text !== "string") return;
  cameraColumn();
  void composer.typeForCamera(request.text).then(
    () => sendResponse({ typed: true }),
    () => sendResponse({ typed: false }),
  );
  return true;
});
/**
 * On camera the chat draws as one centred column (as narrow as the side panel's), so a demo can
 * show it beside a page without cropping. The first click or key from the user restores it.
 */
function cameraColumn(): void {
  document.documentElement.classList.add("camera-column");
  const restore = () => {
    document.documentElement.classList.remove("camera-column");
    removeEventListener("pointerdown", restore, true);
    removeEventListener("keydown", restore, true);
  };
  addEventListener("pointerdown", restore, true);
  addEventListener("keydown", restore, true);
}
let userControl: { tabId: number } | null = null;
function giveBack(tabId: number): void {
  void chrome.runtime.sendMessage({ kind: "browserkit.control.giveback", tabId });
  userControl = null;
  render();
}
let client: UiClient | undefined;
const fetchToolImage = createToolImageLoader(() => client, chatId);
const fetchWorkspaceImage = createWorkspaceImageLoader(() => client, chatId);
let catalogClient: UiClient | undefined;
let subscriptionId = "";
let cursor: { epoch: string; revision: number } | undefined;
let runState: "idle" | "running-unconfirmed" | "uncertain" | "needs_attention" = "idle";
let contextUsage: ChatViewSnapshotDto["contextUsage"] = null;
let reconnectTimer = 0;
let reconnectAttempt = 0;
const connectAndSubscribe = connectionSingleFlight(establishChatConnection, (message) => {
  setConnection("Disconnected", "error");
  showError(message);
  scheduleReconnect();
});
let isClosing = false;
let connection = initialChatConnection();
let notice = chatId ? "" : "This Chat link does not include a valid Chat ID.";
let title = "Chat · Graft";
const pendingSubmits = new Set<string>();
const attemptedContextSubmits = new Set<string>();
let initialSubmitAttempted = false;
const transcript = new TranscriptModel();
let updateUi: (view: ReturnType<typeof createView>) => void;
const resources = new ChatResourcesController(chatId, () => render());
const sidebar = new ChatSidebarController({
  currentChatId: chatId,
  client: () => catalogClient,
  openChat: async (nextChatId) => {
    await openExtensionChat(nextChatId, { reuseCurrentTab: true });
  },
  onChange: () => render(),
  onError: showError,
});
let chatRuns: ChatRunState = { running: new Set(), needs: new Set() };
watchChatRunState((state) => {
  chatRuns = state;
  render();
});
const catalogReconnect = connectSidebarCatalog(
  sidebar,
  () => catalogClient,
  (value) => {
    catalogClient = value;
  },
  () => isClosing,
  showError,
);
const composer = new ChatComposerController(
  chatId,
  () =>
    runState === "running-unconfirmed" || runState === "needs_attention" || pendingSubmits.size > 0,
  () => render(),
  showError,
  (contextId) => void removeChatContext(chatId, contextId),
  (contextId, status) => updateContextStatus(chatId, contextId, status),
);
composer.setCommandHandler((text) => {
  if (!UI_BUILTIN_COMMANDS.has(text)) return false;
  invokePiCommand(text, createView().props);
  return true;
});
const piUi = new ChatPiUiController(
  chatId,
  () => render(),
  (snapshot, nextCursor) => applySnapshot(snapshot, nextCursor, subscriptionId),
  (text, attachments, notice) => composer.loadEditDraft(text, attachments, notice),
  async (forkedChatId) => {
    await openExtensionChat(forkedChatId, {});
  },
  showError,
);
const applyBrowserContextDraft = createBrowserContextDraftHandler({
  chatId,
  composer,
  nativeTransport: __GRAFT_NATIVE_TRANSPORT__,
  attemptedInvocations: attemptedContextSubmits,
  showError,
  readRuntimeState: () => ({
    connected: connection.state === "connected",
    running: runState === "running-unconfirmed",
    hasPendingSubmits: pendingSubmits.size > 0,
  }),
});
// Park: stop the run and keep the chat as paused; Resume sends the same request again later.
window.addEventListener("graft.chat.park", (event) => {
  if ((event as CustomEvent).detail?.chatId !== chatId) return;
  parkChat(chatId, title, lastUserPrompt(transcript.rows));
  composer.props().onStop();
  render();
});
window.addEventListener(PARKED_EVENT, () => render());
function lastUserPrompt(rows: readonly (typeof transcript.rows)[number][]): string {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind !== "entry" || row.entry.message?.role !== "user") continue;
    return row.entry.message.content
      .filter((block) => block.type === "text")
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
  }
  return "";
}
if (new URLSearchParams(location.search).get("host") === "panel")
  watchContextSite(
    () => composer.browserContextUrl,
    () => composer.setBrowserContext(null),
  );
function createView() {
  return createElement(ChatSurface, {
    developmentFixture: !__GRAFT_NATIVE_TRANSPORT__,
    compact: document.body.dataset.host === "orb",
    chatId,
    title,
    connection,
    missingChromeFlags: client?.missingChromeFlags,
    notice,
    onDismissNotice: dismissNotice,
    userControl,
    onGiveBack: giveBack,
    rows: initialDisplay.rows(transcript.rows),
    loadToolImage: fetchToolImage,
    loadWorkspaceImage: fetchWorkspaceImage,
    transcriptActionsDisabled: runState !== "idle",
    chats: sidebar.chats,
    runningChatIds: chatRuns.running,
    needsChatIds: chatRuns.needs,
    onRefreshChats: () => void sidebar.refresh(),
    sidebarOpen: sidebar.open,
    sidebarQuery: sidebar.query,
    composer: {
      ...initialDisplay.composer(composer.props(), transcript.rows, connection.state, runState),
      contextUsage,
      ...piUi.composerProps(),
    },
    ...resources.viewProps(),
    ...piUi.viewProps(),
    onToggleSidebar: () => sidebar.setOpen(!sidebar.open),
    onCloseSidebar: () => sidebar.setOpen(false),
    onSidebarQuery: (value: string) => sidebar.setQuery(value),
    onSelectChat: (nextChatId: string) => void sidebar.openChat(nextChatId),
    ...sidebar.actionProps(),
    onNewChat: () => openNewChat(),
    onAnswerOffer: (offer: AnswerOffer) => void offerAnswer(offer),
    onAnswerWrong: () => void wrongAnswer(),
    parked: parkedChat(chatId),
    onResumeParked: (prompt: string) => {
      unparkChat(chatId);
      void composer.props().onSend(prompt, "followUp", []);
    },
  });
}

async function activeTabUrl(): Promise<string | undefined> {
  const [tab] = await chrome.tabs
    .query({ active: true, lastFocusedWindow: true })
    .catch(() => [] as chrome.tabs.Tab[]);
  return tab?.url;
}

async function offerAnswer(offer: AnswerOffer): Promise<void> {
  const url = await activeTabUrl();
  await sendAnswerOffer({
    client,
    chatId,
    offer,
    wasRunning: runState === "running-unconfirmed",
    answerText: latestAnswerText(transcript.rows),
    ...(url ? { url } : {}),
    onError: showError,
    onNotice: showError,
  });
}

async function wrongAnswer(): Promise<void> {
  if (!client) return;
  const input = reportWrongInput(await activeTabUrl());
  if (input) void managementAction("report_wrong", input).catch(() => undefined);
  void sendAnswerText(
    {
      client,
      chatId,
      wasRunning: runState === "running-unconfirmed",
      onError: showError,
    },
    WRONG_FOLLOW_UP,
  ).catch((error: unknown) => showError(error instanceof Error ? error.message : "Couldn't send."));
}

/** One management action through this chat's grant; throws when Graft refuses it. */
async function managementAction(
  action: "report_wrong",
  input: Record<string, unknown>,
): Promise<void> {
  if (!client) throw new Error("Graft is not connected.");
  const requestId = crypto.randomUUID();
  const after = client.send(
    DaemonUiRequestSchema.parse({
      kind: "command",
      requestId,
      operation: "management.action",
      payload: { chatId, action, input },
    }),
  );
  const response = await client.waitFor(
    (message) =>
      (message.kind === "command.completed" || message.kind === "command.failed") &&
      message.requestId === requestId,
    after,
  );
  if (response.kind === "command.failed") throw new Error(response.message);
}

function render(): void {
  if (updateUi) updateUi(createView());
  else updateUi = mountGraftUi(root, createView());
}
installFileOpenLinks(chatId, () => client);
render();
void initializeChatPreferences(sidebar, document.body.dataset.host !== undefined);
if (notice) showError(notice);
const onStorageChanged = subscribeChatContextDraft(chatId, applyBrowserContextDraft);
receiveAreaCaptures((files) => composer.attachFiles(files));
const closeView = createChatPageCloser(() => ({
  chatId,
  subscriptionId,
  reconnectTimer,
  client,
  catalogClient,
  composer,
  onStorageChanged,
  markClosing: () => {
    isClosing = true;
  },
}));
window.addEventListener("pagehide", closeView, { once: true });
window.addEventListener("pagehide", () => piUi.close(), { once: true });
if (chatId) {
  void catalogReconnect.start();
  void start();
}
async function start(): Promise<void> {
  try {
    await connectAndSubscribe();
  } catch (error) {
    showError(errorMessage(error));
    setConnection("Disconnected", "error");
  }
}
async function establishChatConnection(): Promise<void> {
  if (isClosing || !chatId) return;
  const result = await connectPage({ kind: "chat", chatId });
  if (result.kind !== "connected") {
    setConnection("Disconnected", "error");
    showError(connectionErrorMessage(result.code));
    scheduleReconnect();
    return;
  }
  client = result.client;
  resources.setClient(client);
  composer.setClient(client);
  reconnectAttempt = 0;
  attachChatClientListeners(result.client);
  notice = "";
  setConnection("Connected", "connected");
  try {
    const response = await subscribeSavedChat(client, chatId, cursor ?? undefined);
    if (response.kind === "chat.subscription-failed") {
      showError(`${response.code} · ${response.message}`);
      return;
    }
    if (response.kind === "chat.snapshot")
      applySnapshot(response.snapshot, response.cursor, response.subscriptionId);
    if (response.kind === "chat.resumed") subscriptionId = response.subscriptionId;
    piUi.setClient(client);
    await ensurePanelContext(chatId);
    await applyBrowserContextDraft(await readChatContext(chatId));
    await submitFirstPrompt();
    await applyBrowserContextDraft(await readChatContext(chatId));
    if (resources.open) void resources.refresh();
  } catch (error) {
    showError(errorMessage(error));
  }
}
function attachChatClientListeners(activeClient: UiClient): void {
  observeChatTabStatus(activeClient, chatId);
  activeClient.subscribe(handleDaemonMessage);
  activeClient.socket.addEventListener(
    "close",
    () => {
      if (isClosing || client?.socket !== activeClient.socket) return;
      resources.markDisconnected();
      setConnection("Disconnected", "error");
      showError("Connection lost · trying to reconnect");
      scheduleReconnect();
    },
    { once: true },
  );
}
async function submitFirstPrompt(): Promise<void> {
  if (!__GRAFT_NATIVE_TRANSPORT__ || initialSubmitAttempted || !client) return;
  initialSubmitAttempted = true;
  await submitInitialPrompt(chatId, client, __GRAFT_NATIVE_TRANSPORT__);
  void composer.refreshControls();
}
function handleDaemonMessage(message: DaemonUiResponse): void {
  if (message.kind === "chat.snapshot") {
    if (message.snapshot.chat.chatId === chatId)
      applySnapshot(message.snapshot, message.cursor, message.subscriptionId);
    return;
  }
  if (message.kind === "chat.resumed") {
    subscriptionId = message.subscriptionId;
    return;
  }
  if (message.kind === "chat.event") {
    handleChatEvent(message);
    return;
  }
  if (message.kind === "command.started" && message.chatId === chatId) {
    pendingSubmits.add(message.requestId);
    runState = "running-unconfirmed";
    render();
    return;
  }
  if (message.kind === "command.settled" && message.chatId === chatId) {
    pendingSubmits.delete(message.requestId);
    runState = message.runState;
    if (message.state === "failed") showError(`${message.code} · ${message.message}`);
    render();
    if (message.state === "settled")
      void readChatContext(chatId).then((draft) => applyBrowserContextDraft(draft));
    return;
  }
  if (message.kind === "command.failed") {
    pendingSubmits.delete(message.requestId);
    showError(`${message.code} · ${message.message}`);
    render();
  }
}
function handleChatEvent(message: Extract<DaemonUiResponse, { kind: "chat.event" }>): void {
  if (message.subscriptionId !== subscriptionId) return;
  cursor = message.event.cursor;
  if (message.event.event.kind === "view-replaced") {
    runState = message.event.event.runState;
    contextUsage = message.event.event.contextUsage;
  }
  if (message.event.event.kind === "chat-metadata") {
    document.title = `${message.event.event.title} · Graft`;
    title = document.title;
    render();
    return;
  }
  if (message.event.event.kind === "context-usage") contextUsage = message.event.event.contextUsage;
  if (message.event.event.kind.startsWith("extension-ui-")) piUi.applyEvent(message.event.event);
  transcript.apply(message.event.event);
  logApiWrites(message.event.event, { chatId, task: title.replace(/ · Graft$/, "") });
  if (message.event.event.kind === "run-state") runState = message.event.event.state;
  render();
}
function applySnapshot(
  snapshot: ChatViewSnapshotDto,
  nextCursor: { epoch: string; revision: number },
  nextSubscriptionId: string,
): void {
  if (snapshot.chat.chatId !== chatId) return;
  composer.setProjectName(snapshot.chat.projectId);
  subscriptionId = nextSubscriptionId;
  cursor = nextCursor;
  runState = snapshot.runState;
  contextUsage = snapshot.contextUsage;
  transcript.setSnapshot(snapshot.entries);
  document.title = `${snapshot.chat.title} · Graft`;
  title = document.title;
  if (snapshot.omittedEntryCount > 0 && !omittedNoticeDismissed)
    showError(`${snapshot.omittedEntryCount} earlier Pi entries are outside this view.`);
  else if (snapshot.omittedEntryCount === 0) notice = "";
  render();
}
function setConnection(label: string, state: "connecting" | "connected" | "error"): void {
  connection = { label, state };
  render();
}
let noticeTimer = 0;
/** The "earlier entries" note is informational; once dismissed it stays away for this page. */
let omittedNoticeDismissed = false;
function showError(message: string): void {
  notice = message;
  clearTimeout(noticeTimer);
  // Page-context notes are informational: they leave on their own after a few seconds.
  if (message.startsWith("Page context is saved"))
    noticeTimer = window.setTimeout(() => {
      if (notice !== message) return;
      notice = "";
      render();
    }, 4000);
  render();
}
function dismissNotice(): void {
  if (notice.endsWith("outside this view.")) omittedNoticeDismissed = true;
  clearTimeout(noticeTimer);
  notice = "";
  render();
}
function scheduleReconnect(): void {
  if (isClosing || reconnectTimer) return;
  reconnectTimer = reconnectChat(++reconnectAttempt, () => {
    reconnectTimer = 0;
    return connectAndSubscribe();
  });
}

installLinkBanner();
