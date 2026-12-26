// Opening a tab: create it where the run wants it, record it, and wait for its first page.
import { currentFocusPolicy, engineConfig } from "./engine-config.js";
import { assertBrowserNetwork } from "./native-browser-dns.js";
import { guardPrivateTab } from "./native-browser-private-rules.js";
import type {
  BrowserExecutorRequest,
  BrowserExecutorResult,
  BrowserStep,
} from "@browserkit/protocol";
import { BrowserExecutorResultSchema } from "@browserkit/protocol";
import {
  withBrowserDebugger,
  assertRequestActive,
  bindBrowserSession,
} from "./native-browser-session.js";
import { claimAgentTab, groupAgentTab } from "./native-browser-groups.js";
import { discardOnFailure } from "./native-browser-open-discard.js";
import {
  agentOpenedTab,
  expectAgentActivation,
  forgetAgentTab,
  markAgentTabGrouped,
  trackAgentTab,
} from "./native-browser-tab-cleanup.js";
import { ownerTitle } from "./native-browser-owner.js";
import { enableQuietTab } from "./native-browser-quiet.js";
import { syncAdBlockTab } from "./native-browser-adblock.js";
import { announceForeground } from "./native-browser-focus-notice.js";
import { refreshInventoryTab } from "./native-inventory-client.js";
import { BrowserActionError, assertOpenable, sameIdentity } from "./native-browser-common.js";
import { navigateReady } from "./native-browser-navigation.js";
import { navigationFailure } from "./native-browser-load-result.js";
import { retryBlankOpen } from "./native-browser-blank-open.js";
import { settleOpenedTab } from "./native-browser-tab-replaced.js";
import { noteAgentNavigation, setAgentOpenedTab } from "./evidence/dialogs.js";
import { captureFromTabStart } from "./native-browser-network.js";
import { placementSpace } from "./native-browser-placement.js";
import { matchWindowViewport } from "./native-browser-window-viewport.js";
import type { BrowserIdentity } from "./native-worker-identity.js";
import { normalOrigins, originAllowed, setTabLocks } from "./native-browser-tab-locks.js";
import { mineTabIds } from "./native-browser-tab-cleanup.js";
import { chromeTabWindows, resolveTabWindow } from "./native-browser-tab-window.js";
import {
  ensureSpacesRestored,
  existingUserWindowId,
  knownSpaceWindow,
  noteLabel,
  noteSpace,
  spaceWindow,
} from "./native-browser-spaces.js";

setAgentOpenedTab(agentOpenedTab);

export async function openTab(
  identity: BrowserIdentity,
  request: BrowserExecutorRequest,
): Promise<BrowserExecutorResult> {
  const step = validOpenTab(request, identity);
  await assertBrowserNetwork(step.url);
  const space =
    step.window || step.windowOf !== undefined
      ? "tabs"
      : await placementSpace(step, () => engineConfig.defaultSpace(request.chatId));
  await ensureSpacesRestored();
  const { tab: created, followed } = await createTab(step, request.chatId, space);
  if (created.id === undefined) throw new Error("TARGET_LOST");
  // A tab placed beside other tabs (windowOf, or following the chat's moved tabs) leaves the
  // chat's own window record as it was.
  if (!step.window && !followed)
    noteSpace(request.chatId, space, space === "window" ? created.windowId : undefined);
  trackAgentTab(created.id, request.chatId, { url: step.url });
  const opened = { id: created.id, windowId: created.windowId };
  return discardOnFailure(
    opened.id,
    () => finishOpen(identity, request, step, opened),
    forgetAgentTab,
  );
}

async function finishOpen(
  identity: BrowserIdentity,
  request: BrowserExecutorRequest,
  step: Extract<BrowserStep, { op: "openTab" }>,
  created: { id: number; windowId: number },
): Promise<BrowserExecutorResult> {
  bindBrowserSession(created.id, request.chatId);
  markAgentTabGrouped(created.id);
  claimAgentTab(created.id);
  await lockOpenedTab(created.id, step);
  if (await engineConfig.privateNetwork())
    await guardPrivateTab(created.id, await engineConfig.privateNetworkPorts());
  await groupAgentTab(
    created.id,
    created.windowId,
    request.chatId,
    step.ownerTitle ?? ownerTitle(request.chatId),
  );
  if (step.quiet) await enableQuietTab(created.id, { ads: step.ads === true });
  await syncAdBlockTab(created.id, { chatId: request.chatId }).catch(() => false);
  const navigation = await retryBlankOpen(
    created.id,
    step.url,
    await navigateOpenedTab(created.id, step.url, step.timeoutMs, step.referer, step.window),
  );
  assertRequestActive(request);
  const { id, tab } = await settleOpenedTab(created.id, refreshInventoryTab);
  if (!tab || !sameIdentity(tab.target, identity)) throw new Error("TARGET_LOST");
  bindBrowserSession(id, request.chatId);
  if (id !== created.id) await lockOpenedTab(id, step);
  const label = noteLabel(request.chatId, id, tab.url);
  return BrowserExecutorResultSchema.parse({
    kind: "tab",
    tab: { ...tab, ...(label ? { label, control: "agent" as const } : {}) },
    ...(navigation ? { navigation: "failed" as const, reason: navigation } : {}),
  });
}

/**
 * Opens the tab's page, recording it from its first request. A page that will not load leaves a
 * tab behind: it belongs to this run, so it is reported (navigation: "failed", reason) rather
 * than thrown away as an untracked stray.
 */
async function navigateOpenedTab(
  tabId: number,
  url: string,
  timeoutMs?: number,
  referer?: string,
  window?: { width: number; height: number },
): Promise<string | undefined> {
  try {
    noteAgentNavigation(tabId);
    return await withBrowserDebugger(tabId, async () => {
      await captureFromTabStart(tabId);
      if (window) await matchWindowViewport(tabId, window).catch(() => undefined);
      return navigationFailure(await navigateReady(tabId, url, timeoutMs, referer));
    });
  } catch (error) {
    // The reason names Chrome's own error (net::ERR_CONNECTION_REFUSED…), not just our code.
    const detail = error instanceof BrowserActionError ? error.detail : undefined;
    return (detail ?? (error instanceof Error ? error.message : String(error))).slice(0, 400);
  }
}

// A window of its own is focused and normal-sized, so Chrome keeps painting it (screencasts and
// screenshots of a minimized or hidden window stall). Otherwise the tab opens where the chat's
// tabs are now (the user may have dragged them to another window), or beside step.windowOf.
export async function createTab(
  step: Extract<BrowserStep, { op: "openTab" }>,
  chatId: string,
  space: "window" | "tabs",
): Promise<{ tab: chrome.tabs.Tab; followed: boolean }> {
  const policy = await currentFocusPolicy();
  // Default background runs never bring a tab or window forward. Only Work in front or
  // background mode turned off permits an open to activate; a background tab never does.
  const focusAllowed = policy.agentInFront || !policy.backgroundMode;
  if (step.window)
    return {
      tab: await createWindowTab(step.window, focusAllowed && !step.background),
      followed: false,
    };
  const follow = await resolveTabWindow(chromeTabWindows, {
    ...(step.windowOf !== undefined ? { windowOf: step.windowOf } : {}),
    ownTabs: mineTabIds(chatId),
  });
  const spaceWindowId = space === "window" ? knownSpaceWindow(chatId) : undefined;
  if (space === "window" && (follow === undefined || follow === spaceWindowId)) {
    const tab = await createSpaceTab(chatId);
    if (tab.id !== undefined && tab.active) expectAgentActivation(tab.id);
    return { tab, followed: false };
  }
  // A background tab never takes the user's active tab, whatever the front setting says.
  const front = !step.background && focusAllowed && (step.foreground || policy.agentInFront);
  // A tab placed beside the user's tabs always goes into an existing normal window. Without an
  // explicit windowId Chrome may open a stray separate window on macOS; resolve the user's
  // window here instead of leaving it to Chrome.
  const windowId = follow ?? (space === "tabs" ? await existingUserWindowId() : undefined);
  const tab = await chrome.tabs.create({
    url: "about:blank",
    active: space === "tabs" && front,
    ...(windowId !== undefined ? { windowId } : {}),
  });
  // An explicitly fronted tab is a real foreground switch: never silent. That activation is
  // Graft's own, not the user looking at the tab, so the cleanup tracker must not mark it seen.
  if (tab.id !== undefined && tab.active) expectAgentActivation(tab.id);
  if (space === "tabs" && front && tab.id !== undefined)
    await announceForeground(tab.id, "visible-window");
  return { tab, followed: step.windowOf !== undefined || space === "window" };
}

async function createSpaceTab(chatId: string): Promise<chrome.tabs.Tab> {
  const window = await spaceWindow(chatId);
  // The new window's first tab becomes the agent tab: active inside its unfocused window,
  // so Chrome keeps painting it and every later tab starts from a real page, not a stray blank.
  if (window.freshTabId !== undefined) {
    await chrome.tabs.update(window.freshTabId, { active: true });
    const tab = await chrome.tabs.get(window.freshTabId).catch(() => undefined);
    if (!tab) throw new Error("TARGET_LOST");
    return tab;
  }
  return chrome.tabs.create({ url: "about:blank", active: true, windowId: window.windowId });
}

async function createWindowTab(
  size: { width: number; height: number },
  focused: boolean,
): Promise<chrome.tabs.Tab> {
  const window = await chrome.windows.create({
    url: "about:blank",
    focused,
    type: "normal",
    width: size.width,
    height: size.height,
  });
  const tab = window?.tabs?.[0];
  if (!tab) throw new Error("TARGET_LOST");
  // Only an allowed foreground window opens focused and says why on its tab.
  if (focused && tab.id !== undefined) {
    if (tab.active) expectAgentActivation(tab.id);
    await announceForeground(tab.id, "visible-window");
  }
  return tab;
}

async function lockOpenedTab(
  tabId: number,
  step: Extract<BrowserStep, { op: "openTab" }>,
): Promise<void> {
  await setTabLocks(tabId, {
    ...(step.readOnly ? { readOnly: true } : {}),
    ...(step.allowedOrigins ? { allowedOrigins: step.allowedOrigins } : {}),
  });
}

function validOpenTab(
  request: BrowserExecutorRequest,
  identity: BrowserIdentity,
): Extract<BrowserStep, { op: "openTab" }> {
  if (request.step.op !== "openTab" || request.step.clientInstanceId !== identity.clientInstanceId)
    throw new Error("INVALID_TARGET");
  assertOpenable(request.step.url);
  if (request.step.allowedOrigins) {
    const origins = normalOrigins(request.step.allowedOrigins);
    if (!originAllowed(request.step.url, origins))
      throw new Error(
        `TAB_ORIGIN_BLOCKED: ${request.step.url} is not on the allowedOrigins it lists`,
      );
  }
  return request.step;
}
