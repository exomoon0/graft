// Page context capture for the side panel composer: the current page, a picked tab, or text a
// page tool (React pick, translate) hands over. Captures land in session storage as a handoff the
// panel picks up for the chat that follows the same tab. (The right-click menu that used to feed
// this file is gone; capture itself stays for the composer's context picker and page tools.)

import {
  BrowserContextHandoffSchema,
  PiBrowserContextRecordSchema,
  type BrowserTargetKey,
  type PiBrowserContextRecord,
} from "@graft/protocol";
import {
  currentInventoryTabs,
  refreshInventoryTab,
} from "@browserkit/engine/native-inventory-client";
import { handoffKey, clearAutoPrompt, readChatContext } from "./browser-context-storage.js";
import { NativeClaimBrowserContextSubmitResponseSchema } from "./native-extension-message.js";
import { isPageScopeAllowed } from "./native-worker-tabs.js";

type PageContextInfo = { pageUrl?: string; selectionText?: string };

async function sourceForTab(tabId: number) {
  return (
    (await refreshInventoryTab(tabId)) ??
    currentInventoryTabs().find((candidate) => candidate.target.tabId === tabId)
  );
}

function createContextRecord(
  info: PageContextInfo,
  tab: chrome.tabs.Tab,
  target: BrowserTargetKey | undefined,
) {
  const capturedUrl = info.pageUrl ?? tab.url;
  if (!target || !capturedUrl || !isSafePageUrl(capturedUrl)) return undefined;
  const selection = info.selectionText?.trim();
  const result = PiBrowserContextRecordSchema.safeParse({
    contextId: crypto.randomUUID(),
    kind: selection ? "selection" : "page",
    capturedAt: new Date().toISOString(),
    target,
    url: capturedUrl,
    ...contextFavicon(tab),
    ...(tab.title ? { title: tab.title.slice(0, 512) } : {}),
    ...(selection
      ? {
          selectedText: selection.slice(0, 8000),
          ...(selection.length > 8000 ? { selectionTruncated: true } : {}),
        }
      : {}),
  });
  return result.success ? result.data : undefined;
}

export async function handTabContext(
  tab: chrome.tabs.Tab,
  ensureExecutor: () => Promise<unknown>,
  text?: string,
  autoPrompt?: string,
): Promise<boolean> {
  if (tab.id === undefined || tab.windowId === undefined || tab.windowId < 0) return false;
  await ensureExecutor();
  const source = await sourceForTab(tab.id);
  const context = createContextRecord(
    {
      ...(tab.url ? { pageUrl: tab.url } : {}),
      ...(text ? { selectionText: text } : {}),
    },
    tab,
    source?.target,
  );
  if (!context) return false;
  const handoff = BrowserContextHandoffSchema.parse({
    invocationId: crypto.randomUUID(),
    windowId: tab.windowId,
    context,
    ...(autoPrompt ? { autoPrompt } : {}),
  });
  await chrome.storage.session.set({ [handoffKey(handoff.invocationId)]: handoff });
  return true;
}

function isSafePageUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function contextFavicon(tab: chrome.tabs.Tab): { favIconUrl?: string } {
  return tab.favIconUrl && isSafePageUrl(tab.favIconUrl)
    ? { favIconUrl: tab.favIconUrl.slice(0, 2048) }
    : {};
}

export async function captureCurrentPage(
  ensureExecutor: () => Promise<unknown>,
): Promise<PiBrowserContextRecord | undefined> {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (tab?.id === undefined || !tab.url || !isSafePageUrl(tab.url)) return undefined;
  await ensureExecutor();
  const source = await sourceForTab(tab.id);
  return createContextRecord({ pageUrl: tab.url }, tab, source?.target);
}

export async function captureTabPage(
  tabId: number,
  ensureExecutor: () => Promise<unknown>,
): Promise<PiBrowserContextRecord | undefined> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !isSafePageUrl(tab.url)) return;
  await ensureExecutor();
  const source = await sourceForTab(tabId);
  return createContextRecord({ pageUrl: tab.url }, tab, source?.target);
}

const claimedContextSubmissions = new Set<string>();

export async function claimBrowserContextSubmit(
  sender: chrome.runtime.MessageSender,
  chatId: string,
  invocationId: string,
): Promise<unknown> {
  if (!isPageScopeAllowed(sender, { kind: "chat", chatId })) return invalidSender();
  const claimKey = `${chatId}/${invocationId}`;
  if (claimedContextSubmissions.has(claimKey)) return alreadyClaimed();
  claimedContextSubmissions.add(claimKey);
  const draft = await readChatContext(chatId);
  if (draft?.invocationId !== invocationId || !draft.autoPrompt) return unavailable();
  const prompt = draft.autoPrompt;
  await clearAutoPrompt(chatId, invocationId);
  return NativeClaimBrowserContextSubmitResponseSchema.parse({ ok: true, prompt });
}

function invalidSender() {
  return NativeClaimBrowserContextSubmitResponseSchema.parse({ ok: false, code: "INVALID_SENDER" });
}

function alreadyClaimed() {
  return NativeClaimBrowserContextSubmitResponseSchema.parse({
    ok: false,
    code: "ALREADY_CLAIMED",
  });
}

function unavailable() {
  return NativeClaimBrowserContextSubmitResponseSchema.parse({ ok: false, code: "UNAVAILABLE" });
}
