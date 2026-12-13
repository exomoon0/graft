import { installLinkBanner } from "./link-banner.js";
import { teachSite } from "./teach-site.js";
import { mirrorAgentTabView } from "./agent-tab-view.js";
import { installChatStatusPublisher } from "./chat-tab-status.js";
import { PageReconnect } from "./page-reconnect.js";
import { openNewChat } from "./new-chat-navigation.js";
import { createElement } from "react";
import { DaemonUiRequestSchema, type ChatCatalogItemDto } from "@graft/protocol";
import { mountGraftUi, NewTabHome } from "@graft/ui";
import { followPrivacy } from "./home-privacy.js";
import { markActivityUndone, type ActivityEntry } from "@graft/ui";
import { sendComposerCommand } from "./composer-command.js";
import { HomeModelAccounts } from "./home-model-accounts.js";
import { applyStoredTheme } from "./theme-preferences.js";
import type { UiClient } from "./ui-client-core.js";
import { connectPage, connectionErrorMessage } from "./ui-connection.js";
import { sidePanelSelectionKey } from "./sidebar-selection.js";
import { HomeCatalogController } from "./home-catalog-controller.js";
import { HomeBlockedSites } from "./home-blocked-sites.js";
import { HomeOutsideContext } from "./home-outside-context.js";
import { HomeManagementController } from "./home-management-controller.js";
import { createManagementClient } from "./management-client.js";

const root = requiredElement("root");
const inPanel = new URL(location.href).searchParams.get("host") === "panel";
if (inPanel) document.body.dataset.host = "panel";
void applyStoredTheme();
installChatStatusPublisher();
let client: UiClient | undefined;
const privacy = followPrivacy(() => render());
let chats: ChatCatalogItemDto[] = [];
let connectionLabel = "Starting";
let errorMessage = "";
let runningChatIds: ReadonlySet<string> = new Set();
let needsChatIds: ReadonlySet<string> = new Set();
let openChatIds: ReadonlySet<string> = new Set();
let updateUi: ((view: ReturnType<typeof createView>) => void) | undefined;
const modelAccounts = new HomeModelAccounts(
  (request) => sendComposerCommand(client, request),
  () => render(),
  () => undefined,
);
const catalog = new HomeCatalogController({
  client: () => client,
  onError: showError,
  onClearError: clearError,
  onChange: render,
  refreshHome,
});
const management = new HomeManagementController(
  () => client,
  () => render(),
  (chatId) => void openChat(chatId),
  createManagementClient(__GRAFT_NATIVE_TRANSPORT__, () => client),
);
const blockedSites = new HomeBlockedSites({
  client: () => client,
  onChange: render,
  onError: showError,
});
const outsideContext = new HomeOutsideContext({
  client: () => client,
  onChange: render,
  onError: showError,
});

/** Reverses an API write from Activity, one item at a time, through its learned reverse. */
async function undoActivity(entry: ActivityEntry): Promise<void> {
  const undo = entry.undo;
  if (!undo) return;
  try {
    for (const params of undo.params) {
      const reply = (await chrome.runtime.sendMessage({
        kind: "graft.site.undo",
        site: undo.site,
        operation: undo.operation,
        params,
      })) as { ok?: boolean; error?: string } | undefined;
      if (!reply?.ok) throw new Error(reply?.error ?? "The site refused the change");
    }
    markActivityUndone(entry.id);
  } catch (error) {
    markActivityUndone(entry.id, error instanceof Error ? error.message : String(error));
  }
}

/** Setup & Health's permanent relaunch: the daemon takes no parameters from here. */
async function relaunchChrome(): Promise<"relaunched" | "already-running"> {
  const result = await sendChromeCommand("chrome.relaunch");
  if (result.kind !== "chrome.relaunched") throw new Error("Graft returned an unexpected answer.");
  return result.status;
}

/** Setup & Health's Verify: re-runs the daemon's existing Chrome flags probe. */
async function verifyChromeFlags(): Promise<boolean> {
  const result = await sendChromeCommand("chrome.verify-flags");
  if (result.kind !== "chrome.flags-verified")
    throw new Error("Graft returned an unexpected answer.");
  return result.verified;
}

async function sendChromeCommand(operation: "chrome.relaunch" | "chrome.verify-flags") {
  if (!client) throw new Error("Graft is not connected.");
  const requestId = crypto.randomUUID();
  const after = client.send(
    DaemonUiRequestSchema.parse({ kind: "command", requestId, operation, payload: {} }),
  );
  const response = await client.waitFor(
    (message) =>
      (message.kind === "command.completed" || message.kind === "command.failed") &&
      message.requestId === requestId,
    after,
  );
  if (response.kind === "command.failed") throw new Error(response.message);
  if (response.kind !== "command.completed")
    throw new Error("Graft returned an unexpected answer.");
  return response.result;
}

function createView() {
  return createElement(NewTabHome, {
    developmentFixture: !__GRAFT_NATIVE_TRANSPORT__,
    connectionLabel,
    missingChromeFlags: client?.missingChromeFlags,
    onRelaunchChrome: () => relaunchChrome(),
    onVerifyChromeFlags: () => verifyChromeFlags(),
    chats,
    runningChatIds,
    needsChatIds,
    modelAccounts: modelAccounts.viewProps(),
    openChatIds,
    catalogOpen: catalog.open,
    catalogQuery: catalog.query,
    includeArchived: catalog.includeArchived,
    catalogResults: catalog.results,
    catalogPending: catalog.pending,
    searchWarnings: catalog.searchWarnings,
    error: errorMessage,
    onDismissError: clearError,
    onNewChat: () => (inPanel ? openNewChat() : void showInPanel("")),
    onOpenChat: (chatId: string) => void openChat(chatId),
    onSuggest: () => void showInPanel(""),
    onTeachSite: (host: string) => void teachSite(host),
    onUndoActivity: (entry: ActivityEntry) => void undoActivity(entry),
    onCatalog: () => catalog.show(),
    onCloseCatalog: () => catalog.hide(),
    onCatalogQuery: (query: string) => catalog.setQuery(query),
    onIncludeArchived: (include: boolean) => catalog.setIncludeArchived(include),
    onPin: (chat: ChatCatalogItemDto) => void catalog.togglePinned(chat),
    onArchive: (chat: ChatCatalogItemDto) => void catalog.toggleArchived(chat),
    onDelete: (chat: ChatCatalogItemDto) => void catalog.deleteChat(chat),
    onRename: (chat: ChatCatalogItemDto) => void catalog.rename(chat),
    blockedSites: blockedSites.sites,
    onBlockedSiteAdd: (site: string) => void blockedSites.add(site),
    onBlockedSiteRemove: (site: string) => void blockedSites.remove(site),
    outsideContext: outsideContext.enabled,
    privacy: privacy(),
    onOutsideContext: (enabled: boolean) => void outsideContext.set(enabled),
    ...management.viewProps(),
  });
}

function render(): void {
  if (updateUi) updateUi(createView());
  else updateUi = mountGraftUi(root, createView());
}

if (new URL(location.href).searchParams.get("embedded") === "1")
  document.body.dataset.embedded = "true";
render();
if (!inPanel) void watchRunningChats();
const reconnect = new PageReconnect(start, (message) => {
  connectionLabel = "Reconnecting";
  showError(message);
});
void reconnect.start();
window.addEventListener("focus", () => {
  if (client?.socket.readyState === WebSocket.OPEN) void refreshHome();
});
window.addEventListener("pagehide", () => client?.close(), { once: true });

async function start(): Promise<void> {
  const result = await connectPage({ kind: "catalog" });
  if (result.kind !== "connected") {
    throw new Error(connectionErrorMessage(result.code));
  }
  client = result.client;
  reconnect.watch(client);
  errorMessage = "";
  connectionLabel = "Connected";
  render();
  modelAccounts.refresh();
  await Promise.all([
    management.readPreferences(),
    refreshHome(),
    blockedSites.load(),
    outsideContext.load(),
  ]);
  const selectedChat = new URL(location.href).searchParams.get("chatId");
  if (selectedChat) management.viewProps().onManagementSelectChat(selectedChat);
  if (new URL(location.href).searchParams.get("view") === "chats") catalog.show();
}

async function refreshHome(): Promise<void> {
  const listed = await catalog.listChats(100, "", false);
  if (!listed) return;
  chats = listed;
  openChatIds = await getOpenChatIds();
  render();
}

async function openChat(chatId: string): Promise<void> {
  try {
    await openChatInCurrentTab(chatId);
  } catch (error) {
    showError(toMessage(error));
  }
}

/** In the panel frame the parent swaps to the chat; as a tab, Manage shows it in the side panel. */
async function openChatInCurrentTab(chatId: string): Promise<void> {
  if (inPanel) {
    window.parent.postMessage({ kind: "graft.select-chat", chatId }, location.origin);
    return;
  }
  await showInPanel(chatId);
}

// Manage has no chat of its own: chats and new chats open in the side panel.
// sidePanel.open needs the click's user gesture, so it goes first, before anything awaits.
let windowId: number | undefined;
void chrome.windows.getCurrent().then(
  (current) => (windowId = current.id),
  () => undefined,
);
async function showInPanel(chatId: string): Promise<void> {
  if (windowId === undefined) return;
  const opened = chrome.sidePanel.open({ windowId });
  await chrome.storage.session.set({
    [sidePanelSelectionKey(windowId)]: chatId,
  });
  await opened;
}

async function getOpenChatIds(): Promise<Set<string>> {
  const tabs = await chrome.tabs.query({});
  const ids = new Set<string>();
  for (const tab of tabs) {
    if (!tab.url) continue;
    try {
      const url = new URL(tab.url);
      if (url.pathname === "/chat.html") {
        const chatId = url.searchParams.get("chatId");
        if (chatId) ids.add(chatId);
      }
    } catch {
      /* Non-extension tabs are not Chat views. */
    }
  }
  return ids;
}

// The worker mirrors each chat's working state into session storage (core-attention-bridge);
// orbs record the chat that is waiting for the user (orb-control).
const WORKING_PREFIX = "graft-chat-working-";
const NEEDS_PREFIX = "graft-orb-needs:";
async function watchRunningChats(): Promise<void> {
  const read = async () => {
    const values = await chrome.storage.session.get(null);
    runningChatIds = new Set(
      Object.entries(values)
        .filter(([key, value]) => key.startsWith(WORKING_PREFIX) && value === "working")
        .map(([key]) => key.slice(WORKING_PREFIX.length)),
    );
    needsChatIds = new Set(
      Object.entries(values)
        .filter(([key, value]) => key.startsWith(NEEDS_PREFIX) && typeof value === "string")
        .map(([, value]) => value as string),
    );
    render();
  };
  chrome.storage.session.onChanged.addListener((changes) => {
    if (
      Object.keys(changes).some((key) =>
        [WORKING_PREFIX, NEEDS_PREFIX].some((p) => key.startsWith(p)),
      )
    )
      void read();
  });
  await read().catch(() => undefined);
}

function showError(message: string): void {
  errorMessage = message;
  render();
}
function clearError(): void {
  errorMessage = "";
  render();
}
function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The local Chat command could not complete.";
}
function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing New Tab root: ${id}`);
  return element;
}

mirrorAgentTabView();

installLinkBanner();
