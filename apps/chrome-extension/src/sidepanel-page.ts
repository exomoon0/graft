import { mirrorAgentTabView } from "./agent-tab-view.js";
import { installChatStatusPublisher } from "./chat-tab-status.js";
import "./project-bridge.js";
import { parkedChats, requestProject } from "@graft/ui";
import type { ProjectDto } from "@graft/protocol";
import { PageReconnect } from "./page-reconnect.js";
import { createElement } from "react";
import { ChatIdSchema, DaemonUiRequestSchema, type DaemonUiResponse } from "@graft/protocol";
import { mountGraftUi, SidePanel, type SidePanelProps } from "@graft/ui";
import type { UiClient } from "./ui-client-core.js";
import { connectPage, connectionErrorMessage } from "./ui-connection.js";
import { handoffKey, pendingHandoffs, saveChatContext } from "./browser-context-storage.js";
import { applyStoredTheme } from "./theme-preferences.js";
import { observePanelFrameTitle } from "./panel-frame-title.js";
import { sidePanelSelectionKey as selectionKey } from "./sidebar-selection.js";
import { openManage } from "./manage-tab.js";
import { finishWaiting, openWaitingTab, watchWaiting } from "./sidepanel-waiting.js";
import type { WaitingItem } from "@graft/ui";

const root = requiredElement("root");
installChatStatusPublisher();

// Opening the side panel dismisses the orb on the page beside it: one Graft at a time.
void chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(([tab]) =>
    tab?.id === undefined
      ? undefined
      : chrome.tabs.sendMessage(tab.id, { kind: "graft.orb.hide", keepRunning: false }),
  )
  .catch(() => undefined);
let client: UiClient | undefined;
let windowId: number | undefined;
let chats: Array<{
  chatId: string;
  title: string;
  updatedAt: string;
  running?: boolean;
  waiting?: boolean;
}> = [];
let selectedChatId = "";
let draftProjectId = "";
let pickerOpen = false;
let status = "Loading Chats…";
let updateUi: ((view: ReturnType<typeof createView>) => void) | undefined;
let routingContext = false;
let waiting: WaitingItem[] = [];
let projects: ProjectDto[] = [];
const CHATS_CACHE = "graft-panel-chats";

window.addEventListener("message", (event) => {
  if (
    event.origin !== location.origin ||
    event.source !== document.querySelector<HTMLIFrameElement>("#chat-frame")?.contentWindow
  )
    return;
  if (event.data?.kind === "graft.new-chat") {
    void selectChat("").then(() => {
      draftProjectId = ChatIdSchema.safeParse(event.data.projectId).success
        ? event.data.projectId
        : "";
      render();
    });
    return;
  }
  if (
    event.data?.kind !== "graft.select-chat" ||
    !ChatIdSchema.safeParse(event.data.chatId).success
  )
    return;
  void refreshChats().then(() => selectChat(event.data.chatId));
});

function createView() {
  const chatUrl = selectedChatId
    ? `${chrome.runtime.getURL("chat.html")}?chatId=${encodeURIComponent(selectedChatId)}&host=panel`
    : chrome.runtime.getURL("home.html") +
      "?host=panel" +
      (draftProjectId ? "&projectId=" + encodeURIComponent(draftProjectId) : "");
  const parked = parkedChats();
  const props: SidePanelProps = {
    chats: chats.map((chat) => (parked[chat.chatId] ? { ...chat, parked: true } : chat)),
    projects,
    onDeleteChats: (ids) => void deleteChats(ids),
    onMoveChats: (ids, projectId) => void moveChats(ids, projectId),
    selectedChatId,
    status,
    pickerOpen,
    chatFrameSrc: chatUrl,
    onTogglePicker: (open) => setPickerOpen(open),
    onSelect: (chatId) => void selectChat(chatId),
    onNew: () => void selectChat(""),
    onManage: () => {
      setPickerOpen(false);
      void openManage();
    },
    waiting,
    onOpenWaiting: (tabId) => void openWaitingTab(tabId),
    onDoneWaiting: (tabId) => void finishWaiting(tabId),
  };
  return createElement(SidePanel, props);
}

function render(): void {
  if (updateUi) updateUi(createView());
  else updateUi = mountGraftUi(root, createView());
}
function setPickerOpen(open: boolean): void {
  pickerOpen = open;
  render();
}

const stopObservingTitle = observePanelFrameTitle(
  root,
  () => selectedChatId,
  (chatId, title) => {
    const chat = chats.find((item) => item.chatId === chatId);
    if (!chat || chat.title === title) return;
    chat.title = title;
    render();
  },
);
window.addEventListener("pagehide", stopObservingTitle, { once: true });
const stopWaiting = watchWaiting((next) => {
  waiting = next;
  render();
});
window.addEventListener("pagehide", stopWaiting, { once: true });
render();
void applyStoredTheme();
void hydrateEarly();
const reconnect = new PageReconnect(start, (message) => {
  status = message;
  render();
});
void reconnect.start();
window.addEventListener("pagehide", () => client?.close(), { once: true });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session") return;
  void routePendingContext();
  // Another surface (the orb's Open chat) chose the chat this window's panel shows.
  const chosen = windowId === undefined ? undefined : changes[selectionKey(windowId)]?.newValue;
  if (typeof chosen === "string" && chosen !== selectedChatId && client)
    void refreshChats().then(() => selectChat(chosen, false));
});

/** The cached chat list and the window's chosen chat paint at once, so the panel is never blank
 * while the daemon connects; the chat page starts loading in parallel. start() checks both. */
async function hydrateEarly(): Promise<void> {
  try {
    const current = await chrome.windows.getCurrent();
    if (current.id === undefined) return;
    const key = selectionKey(current.id);
    const stored = (await chrome.storage.session.get([key, CHATS_CACHE])) as Record<
      string,
      unknown
    >;
    const cached = stored[CHATS_CACHE];
    if (!chats.length && Array.isArray(cached)) chats = cached as typeof chats;
    const saved = stored[key];
    if (!selectedChatId && typeof saved === "string" && ChatIdSchema.safeParse(saved).success)
      selectedChatId = saved;
    render();
  } catch {
    // The full start still runs.
  }
}

async function start(): Promise<void> {
  status = "Connecting to the local daemon…";
  try {
    const currentWindow = await chrome.windows.getCurrent();
    if (currentWindow.id === undefined) throw new Error("The browser window is unavailable.");
    windowId = currentWindow.id;
    const connection = await connectPage({ kind: "catalog" });
    if (connection.kind !== "connected") throw new Error(connectionErrorMessage(connection.code));
    client = connection.client;
    reconnect.watch(client);
    client.subscribe(handleDaemonMessage);
    const stored = await chrome.storage.session.get(selectionKey(windowId));
    const savedId = stored[selectionKey(windowId)];
    await refreshChats();
    void loadProjects();
    status = "";
    // A link (`sidepanel.html?chatId=…`, from a CLI run or a shared link) wins over the last pick.
    const wanted = new URL(location.href).searchParams.get("chatId");
    const target =
      wanted && chats.some((chat) => chat.chatId === wanted)
        ? wanted
        : typeof savedId === "string" && chats.some((chat) => chat.chatId === savedId)
          ? savedId
          : undefined;
    if (target) await selectChat(target, false);
    else {
      selectedChatId = "";
      render();
    }
    await routePendingContext();
    if (!selectedChatId) render();
  } catch (error) {
    status = `Graft is unavailable · ${messageOf(error)}`;
    render();
    throw error;
  }
}

/** One command to the daemon, and its completed result. */
async function command(operation: string, payload: Record<string, unknown>): Promise<unknown> {
  const connected = requireClient();
  const requestId = crypto.randomUUID();
  const after = connected.send(
    DaemonUiRequestSchema.parse({ kind: "command", requestId, operation, payload }),
  );
  const response = await connected.waitFor(
    (message) =>
      (message.kind === "command.completed" || message.kind === "command.failed") &&
      message.requestId === requestId,
    after,
  );
  if (response.kind === "command.failed") throw new Error(response.message);
  return response.kind === "command.completed" ? response.result : undefined;
}

async function deleteChats(ids: readonly string[]): Promise<void> {
  try {
    for (const chatId of ids) await command("chat.delete", { chatId });
    await refreshChats();
  } catch (error) {
    status = `Could not delete chats · ${messageOf(error)}`;
    render();
  }
}

async function moveChats(ids: readonly string[], projectId: string | null): Promise<void> {
  try {
    for (const chatId of ids) await command("chat.update", { chatId, projectId });
    await refreshChats();
  } catch (error) {
    status = `Could not move chats · ${messageOf(error)}`;
    render();
  }
}

async function loadProjects(): Promise<void> {
  try {
    const result = (await requestProject("project.list")) as { projects?: ProjectDto[] };
    projects = result.projects ?? [];
    render();
  } catch {
    // Projects are optional here; bulk move simply stays hidden.
  }
}

async function refreshChats(): Promise<void> {
  const connected = requireClient();
  const requestId = crypto.randomUUID();
  const after = connected.send(
    DaemonUiRequestSchema.parse({
      kind: "command",
      requestId,
      operation: "chat.list",
      payload: { limit: 100 },
    }),
  );
  const response = await connected.waitFor(
    (message) =>
      (message.kind === "command.completed" || message.kind === "command.failed") &&
      message.requestId === requestId,
    after,
  );
  if (response.kind !== "command.completed" || response.result.kind !== "chat.listed")
    throw new Error(response.kind === "command.failed" ? response.message : "INVALID_CHAT_LIST");
  chats = response.result.chats.map(({ chatId, title, updatedAt, running, waiting }) => ({
    chatId,
    title,
    updatedAt,
    ...(running ? { running: true } : {}),
    ...(waiting ? { waiting: true } : {}),
  }));
  void chrome.storage.session.set({ [CHATS_CACHE]: chats.slice(0, 50) }).catch(() => undefined);
  render();
  if (selectedChatId && !chats.some((chat) => chat.chatId === selectedChatId))
    await selectChat("", false);
}

async function selectChat(candidate: string, persist = true): Promise<void> {
  draftProjectId = "";
  const parsed = ChatIdSchema.safeParse(candidate);
  if (!parsed.success || !chats.some((chat) => chat.chatId === parsed.data)) {
    selectedChatId = "";
    if (persist && windowId !== undefined)
      await chrome.storage.session.remove(selectionKey(windowId));
    setPickerOpen(false);
    return;
  }
  selectedChatId = parsed.data;
  setPickerOpen(false);
  if (persist && windowId !== undefined)
    await chrome.storage.session.set({ [selectionKey(windowId)]: selectedChatId });
  render();
}

async function createChat(): Promise<void> {
  try {
    const connected = requireClient();
    const requestId = crypto.randomUUID();
    const after = connected.send(
      DaemonUiRequestSchema.parse({
        kind: "command",
        requestId,
        operation: "chat.create",
        payload: { title: "New Chat" },
      }),
    );
    const response = await connected.waitFor(
      (message) =>
        (message.kind === "command.completed" || message.kind === "command.failed") &&
        message.requestId === requestId,
      after,
    );
    if (response.kind !== "command.completed" || response.result.kind !== "chat.created")
      throw new Error(
        response.kind === "command.failed" ? response.message : "INVALID_CREATE_RESPONSE",
      );
    await refreshChats();
    await selectChat(response.result.chat.chatId);
  } catch (error) {
    status = `Could not create Chat · ${messageOf(error)}`;
    render();
  }
}

async function routePendingContext(): Promise<void> {
  if (routingContext || windowId === undefined || !client) return;
  routingContext = true;
  try {
    while (true) {
      const pending = await pendingHandoffs(windowId);
      if (!pending.length) return;
      if (!selectedChatId) await createChat();
      const targetChatId = selectedChatId;
      if (!targetChatId) return;
      for (const handoff of pending) {
        await saveChatContext(targetChatId, handoff);
        await chrome.storage.session.remove(handoffKey(handoff.invocationId));
      }
    }
  } catch (error) {
    status = `Could not attach page context · ${messageOf(error)}`;
    render();
  } finally {
    routingContext = false;
  }
}

function handleDaemonMessage(message: DaemonUiResponse): void {
  if (
    message.kind === "chat.event" &&
    message.chatId === selectedChatId &&
    message.event.event.kind === "chat-metadata"
  )
    void refreshChats();
}
function requireClient(): UiClient {
  if (!client) throw new Error("The local daemon is unavailable.");
  return client;
}
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "LOCAL_ERROR";
}
function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing side-panel root: ${id}`);
  return element;
}

mirrorAgentTabView();
