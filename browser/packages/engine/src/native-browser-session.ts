import { removeAgentCursor, showAgentBadge, showAgentGlow } from "./native-browser-cursor.js";
import {
  attachBlockHint,
  attachBlockKind,
  attachBlockedByFrame,
  forgetDebuggerBlock,
  renewAttach,
} from "./native-browser-attach-block.js";
import {
  evictForeignFrames,
  FOREIGN_FRAME,
  protectedUiError,
  webPage,
} from "./native-browser-foreign-frames.js";
import {
  armDiagnostics,
  forgetDiagnostics,
  releaseBrowserEvents,
} from "./native-browser-events.js";
import { ensureFedCm, forgetFedCm } from "./native-browser-fedcm.js";
import { withLock } from "./native-browser-scheduler.js";
import { trackBrowserActivity, forgetBrowserActivity } from "./native-browser-navigation.js";
import {
  BrowserActionError,
  restrictedPage,
  restrictedPageError,
} from "./native-browser-common.js";
import {
  diagnoseExtensionFrames,
  forgetExtensionFrameOutcome,
  recordExtensionFrameOutcome,
  type ExtensionFrameKind,
} from "./native-browser-extension-frame-diagnosis.js";
import { leaveLoopback, useLoopback } from "./native-browser-loopback.js";
import { requestPasswordManagerHandoff } from "./native-browser-extension-frame-handoff.js";
import { engineDebug } from "./native-debug-log.js";
import { forgetDomains } from "./cdp/domains.js";
import { forgetTrees } from "./native-browser-tree-baselines.js";
import { bounded, send, sendWake } from "./cdp/send.js";
import { engineConfig } from "./engine-config.js";
import { currentInventoryTabs } from "./native-inventory-client.js";
import {
  resetChatTabs,
  tidyAllChatTabs,
  tidyChatTabs,
  touchAgentTab,
} from "./native-browser-tab-cleanup.js";
import { forgetChatShares } from "./native-browser-tab-ownership.js";
import type { BrowserExecutorRequest } from "@browserkit/protocol";
import { onEngineInstall } from "./native-engine-install.js";
import {
  followReplacement,
  recordReplacement,
  reviveDiscardedTab,
} from "./native-browser-replaced.js";

interface Attachment {
  chatId: string;
  attached: Promise<void>;
  timer?: number | undefined;
}
const attachments = new Map<number, Attachment>();
const owners = new Map<number, string>();
const cancelled = new Map<number, string | undefined>();
const closing = new Map<number, Promise<void>>();
/** Tabs that must stay attached while idle, e.g. while their network traffic is being recorded. */
const held = new Set<number>();
const attachListeners = new Set<(tabId: number) => Promise<void> | void>();
const boundListeners = new Set<(tabId: number) => void>();

/** Keeps (or stops keeping) a tab's debugger attached through idle periods. */
export function holdBrowserDebugger(tabId: number, hold: boolean): void {
  if (hold) held.add(tabId);
  else held.delete(tabId);
}

/** Runs after every debugger attach, so features can re-enable the CDP domains they need. */
export function onBrowserDebuggerAttached(listener: (tabId: number) => Promise<void> | void): void {
  attachListeners.add(listener);
}

/** Runs when a tab is newly bound to a chat, including one opened mid-run. */
export function onBrowserSessionBound(listener: (tabId: number) => void): void {
  boundListeners.add(listener);
}

/** Whether this extension's debugger is attached (or attaching) to the tab. */
export function browserDebuggerAttached(tabId: number): boolean {
  return attachments.has(followReplacement(tabId));
}

// A mutating run attaches once and stays attached until it ends; the debugger leaves 20 s after
// the run, never between its steps (a detach/attach cycle mid-run flashes Chrome's debugging bar).
export const RUN_END_DETACH_MS = 20_000;
const IDLE_DETACH_MS = 90_000;
const runs = new Map<string, number>();

/** A run (a code cell) of this chat started: its attached tabs stay attached until it ends. */
export function beginBrowserRun(chatId: string): void {
  runs.set(chatId, (runs.get(chatId) ?? 0) + 1);
}

/** The run ended: each tab it attached detaches after RUN_END_DETACH_MS unless a step comes. */
export function endBrowserRun(chatId: string): void {
  const left = (runs.get(chatId) ?? 1) - 1;
  if (left > 0) {
    runs.set(chatId, left);
    return;
  }
  runs.delete(chatId);
  for (const [tabId, entry] of attachments) {
    if (entry.chatId !== chatId) continue;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = globalThis.setTimeout(() => idleDetach(tabId), RUN_END_DETACH_MS);
  }
}

/** Marks a run of this chat as started (true) or ended (false). */
export function browserRun(chatId: string, started: boolean): void {
  if (started) beginBrowserRun(chatId);
  else endBrowserRun(chatId);
  notifyRunChange();
}

/** Chats with a browser-code cell in flight right now (the tab-group title's "active"). */
export function activeRunChats(): Set<string> {
  return new Set([...runs].filter(([, count]) => count > 0).map(([chatId]) => chatId));
}

/** Whether this chat has a cell in flight: its tab claims are live, never stale. */
export function chatRunActive(chatId: string): boolean {
  return (runs.get(chatId) ?? 0) > 0;
}

const runListeners = new Set<() => void>();
/** Runs when a cell starts or ends, or a cell starts/stops waiting on the user. */
export function onBrowserRunChange(listener: () => void): void {
  runListeners.add(listener);
}
function notifyRunChange(): void {
  for (const listener of runListeners) {
    try {
      listener();
    } catch {
      // A listener (the tab-group title) must never break the run lifecycle.
    }
  }
}

/** Chats whose cell is paused waiting on the user (an approval or a hand-off). */
const waitingChatsSet = new Set<string>();
export function noteWaitingForUser(chatId: string, waiting: boolean): void {
  if (waiting) waitingChatsSet.add(chatId);
  else waitingChatsSet.delete(chatId);
  notifyRunChange();
}
export function waitingChats(): Set<string> {
  return new Set(waitingChatsSet);
}

/**
 * Drops a stale holder's claim on one tab (its chat has no cell in flight and the tab sat
 * untouched past the caller's TTL): the debugger detaches and ownership clears, so another
 * session can drive or close the tab instead of finding it locked forever. True when a
 * claim was actually held.
 */
export function releaseStaleOwner(tabId: number): boolean {
  const id = followReplacement(tabId);
  const hadOwner = owners.has(id) || owners.has(tabId);
  const hadAttachment = attachments.has(id) || attachments.has(tabId);
  if (!hadOwner && !hadAttachment) return false;
  void detach(id);
  if (id !== tabId) void detach(tabId);
  owners.delete(id);
  owners.delete(tabId);
  persistBrowserOwners(owners);
  return true;
}

function armIdle(tabId: number, entry: Attachment): void {
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  entry.timer = runs.has(entry.chatId)
    ? undefined
    : globalThis.setTimeout(() => idleDetach(tabId), IDLE_DETACH_MS);
}

function idleDetach(tabId: number): void {
  const entry = attachments.get(tabId);
  if (held.has(tabId) && entry) {
    entry.timer = globalThis.setTimeout(() => idleDetach(tabId), IDLE_DETACH_MS);
    return;
  }
  void detach(tabId);
}

onEngineInstall(() => {
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return;
    forget(source.tabId);
    // Chrome (or its debugging bar) took the tab: the synthetic cursor and pill go with the
    // attachment, every time, instead of lingering unwatched on the page. Immediate: the
    // just-detached hidden tab may freeze before a fade/glide timer could run.
    void removeAgentCursor(source.tabId, true);
    if (reason === "canceled_by_user") cancelled.set(source.tabId, owners.get(source.tabId));
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    held.delete(tabId);
    emulated.delete(tabId);
    forget(tabId);
    forgetDebuggerBlock(tabId);
    owners.delete(tabId);
    cancelled.delete(tabId);
  });
  // A discarded or prerendered tab comes back under a new id: it stays the same run's tab.
  chrome.tabs.onReplaced.addListener((addedId, removedId) => {
    recordReplacement(removedId, addedId);
    const owner = owners.get(removedId);
    forget(removedId);
    owners.delete(removedId);
    if (owner) bindBrowserSession(addedId, owner);
  });
});

/** Tabs held by a chat's session, or by any session. */
export function browserSessionTabs(chatId?: string): number[] {
  return [...owners].filter(([, owner]) => !chatId || owner === chatId).map(([tabId]) => tabId);
}
export function browserSessionOwner(tabId: number): string | undefined {
  return owners.get(followReplacement(tabId));
}

/**
 * The chat actively driving a tab: its debugger is attached for that chat's steps. An owner that
 * has gone idle (or was only borrowed once) is not a holder, so a user can hand a tab to another
 * chat after a pause. Two chats driving one tab at once is never legitimate: the second must fail
 * fast rather than queue behind CDP calls on a tab the first chat owns.
 */
export function browserSessionHolder(tabId: number): string | undefined {
  return attachments.get(followReplacement(tabId))?.chatId;
}

export function bindBrowserSession(tabId: number, chatId: string): void {
  const changed = owners.get(tabId) !== chatId;
  owners.set(tabId, chatId);
  persistBrowserOwners(owners);
  if (changed) for (const listener of boundListeners) listener(tabId);
}

/** Attaches for a caller that sends its own debugger commands (CDP clients); errors stay its own. */
export async function ensureBrowserAttachment(tabId: number, chatId: string): Promise<void> {
  bindBrowserSession(tabId, chatId);
  let entry = attachments.get(tabId);
  if (!entry) {
    entry = { chatId, attached: attach(tabId) };
    attachments.set(tabId, entry);
  }
  await entry.attached;
  touchAgentTab(tabId);
}

const NOT_READY =
  /different extension|Cannot access a chrome-extension|Cannot access a chrome: ?URL/i;

// A tab that is still on a new-tab or extension page cannot be debugged yet; wait briefly and retry.
export async function withBrowserDebugger<T>(
  tabId: number,
  action: (debuggee: chrome.debugger.Debuggee) => Promise<T>,
): Promise<T> {
  tabId = followReplacement(tabId);
  // Restricted pages (chrome://, another extension's page, Web Store, file:) cannot be
  // debugged: refuse at once instead of retrying a Chrome access refusal for seconds.
  const before = await chrome.tabs.get?.(tabId).catch(() => undefined);
  if (before?.url && restrictedPage(before.url)) throw restrictedPageError(before.url);
  let evicted = 0;
  let looped = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await runWithBrowserDebugger(tabId, action);
    } catch (error) {
      const text = String(error instanceof Error ? error.message : error);
      // On a web page the same errors mean another extension's frame: remove it and attach again.
      if (FOREIGN_FRAME.test(text) && (await webPage(tabId))) {
        const diagnosis = await diagnoseExtensionFrames(tabId).catch(() => undefined);
        engineDebug("debugger", "foreign-frame", {
          tab: tabId,
          kind: diagnosis?.kind,
          text: text.slice(0, 160),
          evicted,
        });
        // A login page's manager frame (visible popup or suspected) is the user's own menu and
        // is never evicted: a managed profile's loopback fallback drives the tab, and without
        // one the step fails honestly with one hand-off card so the sign-in goes to the user.
        if (
          diagnosis?.kind === "popup_confirmed" ||
          diagnosis?.kind === "extension_frame_suspected" ||
          diagnosis?.kind === "none"
        ) {
          if (!looped && (await useLoopback(tabId))) {
            looped = true;
            continue;
          }
          if (diagnosis?.kind === "popup_confirmed" || diagnosis?.kind === "extension_frame_suspected") {
            recordExtensionFrameOutcome(tabId, diagnosis.kind);
            void requestPasswordManagerHandoff(tabId).catch(() => "cancelled");
          }
          throw error;
        }
        if (evicted >= 2) throw protectedUiError();
        evicted += 1;
        await evictForeignFrames(tabId);
        await detach(tabId);
        continue;
      }
      if (/Cannot access a chrome|different extension/i.test(text)) {
        const live = await chrome.tabs.get?.(tabId).catch(() => undefined);
        if (live?.url && restrictedPage(live.url)) throw restrictedPageError(live.url);
      }
      if (attempt >= 4 || !NOT_READY.test(text)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
}

async function runWithBrowserDebugger<T>(
  tabId: number,
  action: (debuggee: chrome.debugger.Debuggee) => Promise<T>,
): Promise<T> {
  await closing.get(tabId);
  // Cancel on Chrome's debugging bar dropped this tab: say so once, then take it back.
  if (cancelled.has(tabId)) {
    cancelled.delete(tabId);
    throw new Error("DEBUGGER_DETACHED");
  }
  const chatId = owners.get(tabId);
  if (!chatId) throw new Error("CLAIM_CONFLICT");
  let entry = attachments.get(tabId);
  if (!entry) {
    entry = { chatId, attached: attach(tabId) };
    attachments.set(tabId, entry);
  }
  try {
    await entry.attached;
    touchAgentTab(tabId);
    await ensureBrowserViewport(tabId);
    if (attachments.get(tabId) !== entry) throw new Error("DEBUGGER_DETACHED");
    if (networkWanted.has(tabId)) await ensureNetwork(tabId);
    await ensureFedCm(tabId);
    armIdle(tabId, entry);
    void showAgentBadge(tabId);
    void chrome.action.setTitle({ tabId, title: engineConfig.controllingTitle(chatId) });
    return await action({ tabId });
  } catch (error) {
    const code = error instanceof Error ? (error.message.split(":")[0]?.trim() ?? "") : "";
    if (
      attachments.get(tabId) !== entry ||
      !(error instanceof Error) ||
      ![
        "STALE_REF",
        "AMBIGUOUS_TARGET",
        "TARGET_NOT_FOUND",
        "TARGET_HIDDEN",
        "TARGET_DISABLED",
        "FILE_INPUT",
        "TARGET_BLOCKED",
        "NOT_EDITABLE",
        "INPUT_FAILED",
        "INPUT_NOT_APPLIED",
        "INVALID_TARGET",
        "TIMEOUT",
      ].includes(code)
    )
      await detach(tabId);
    throw error;
  }
}

/** Stop control of one tab: clear ownership, cursor, glow, badge/title and detach the debugger.
 * The tab itself stays open for the user. True when this extension was driving it. */
export async function releaseBrowserTab(tabId: number): Promise<boolean> {
  const id = followReplacement(tabId);
  const hadOwner = owners.has(id);
  const hadAttachment = attachments.has(id);
  if (!hadOwner && !hadAttachment) return false;
  owners.delete(id);
  cancelled.delete(id);
  persistBrowserOwners(owners);
  if (hadAttachment) await detach(id);
  else forget(id);
  return true;
}

export async function releaseBrowserSessions(chatId?: string, reset = false): Promise<void> {
  releaseBrowserEvents(chatId);
  // A finished session's explicit shares end with it; a nameless release ends every share.
  if (chatId) forgetChatShares(chatId);
  if (reset || !chatId)
    for (const [tabId, owner] of cancelled)
      if (!chatId || owner === chatId) cancelled.delete(tabId);
  const tabs = [...owners].filter(([, owner]) => !chatId || owner === chatId);
  for (const [tabId] of tabs) {
    // Immediate, issued before the detach below: a hidden tab frozen by the detach must not
    // strand a fading/glide-home host (the daemon-drop teardown race). Fire-and-forget: a
    // scripting call that never answers must not hold the release (or the detach) hostage.
    void removeAgentCursor(tabId, true);
    owners.delete(tabId);
    if (reset || !chatId) cancelled.delete(tabId);
    await detach(tabId);
  }
  persistBrowserOwners(owners);
}

function forget(tabId: number): void {
  const entry = attachments.get(tabId);
  if (entry?.timer !== undefined) clearTimeout(entry.timer);
  attachments.delete(tabId);
  forgetDomains(tabId);
  forgetTrees(tabId);
  networkOn.delete(tabId);
  networkWanted.delete(tabId);
  networkFlight.delete(tabId);
  forgetFedCm(tabId);
  forgetDiagnostics(tabId);
  forgetBrowserActivity(tabId);
  forgetExtensionFrameOutcome(tabId);
  leaveLoopback(tabId);
  void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
  void chrome.action.setTitle({ tabId, title: engineConfig.idleTitle }).catch(() => undefined);
}

// Every step of attaching has a time limit (cdp/send.ts): a hung renderer answers no command, and an
// attach that waits forever wedges the whole cell. A frozen tab is woken once
// (Page.setWebLifecycleState); one that still does not answer is TAB_UNRESPONSIVE.
const ATTACH_MS = 10_000;

async function attachOnce(tabId: number): Promise<void> {
  try {
    await renewAttach(tabId, () =>
      bounded(tabId, chrome.debugger.attach({ tabId }, "1.3"), ATTACH_MS, "attach"),
    );
  } catch (error) {
    if (!/already attached/i.test(String(error))) throw error;
    // send succeeds only for our extension's attachment; do not take over DevTools. When it
    // fails, someone else holds the tab: it stays ours, marked blocked, and the next step retries.
    await renewAttach(tabId, () =>
      send({ tabId }, "Page.getFrameTree", undefined, { label: "attach", cls: "attach" }).catch(
        (cause: unknown) => {
          const text = String(cause instanceof Error ? cause.message : cause);
          // A manager's chrome-extension:// frame in the page also makes this probe fail;
          // labelling that "another debugger" sends the user to close the wrong thing, and
          // renewAttach would lose the cause it needs to tell the two apart.
          throw new Error(
            attachBlockKind(text) === "extension-frame"
              ? text
              : "Another debugger is already attached: " + text,
          );
        },
      ),
    );
  }
}

/** The honest, inspection-backed failure for an extension-frame attach block with no way around it. */
async function honestAttachBlock(
  tabId: number,
  error: unknown,
  kind: ExtensionFrameKind | undefined,
): Promise<Error> {
  const outcome =
    kind === "popup_confirmed" || kind === "extension_frame_suspected" ? kind : undefined;
  if (outcome) {
    recordExtensionFrameOutcome(tabId, outcome);
    // Pause cleanly with one honest hand-off card (deduped per tab): the step fails with what
    // the inspection actually saw, and the person signs in with their manager, then returns
    // control. Never awaited here, so the failing step still reports at once.
    void requestPasswordManagerHandoff(tabId).catch(() => "cancelled");
  }
  const autofillOn = await engineConfig
    .allowPasswordManagerAutofill()
    .then((value) => value === true)
    .catch(() => false);
  const cause = error instanceof BrowserActionError ? error.detail : String(error);
  return new BrowserActionError(
    "DEBUGGER_DETACHED",
    `Tab ${tabId} is blocked by another extension (${attachBlockHint("extension-frame", autofillOn, outcome)}); it stays yours and the next step retries. Cause: ${cause.slice(0, 300)}`,
  );
}

async function attach(tabId: number, repairs = 0): Promise<void> {
  // Memory Saver discards background tabs, agent tabs first: load it back before driving it.
  await reviveDiscardedTab(tabId);
  let loopback = false;
  try {
    await attachOnce(tabId);
  } catch (error) {
    if (!attachBlockedByFrame(error)) throw error;
    const diagnosis = await diagnoseExtensionFrames(tabId).catch(() => undefined);
    // A signed-in dashboard can carry a manager's invisible background frame with no login
    // form at all: that stray frame is safe to remove (even with passwordManagerAutofill on)
    // and the attach is retried at once, so ordinary browsing keeps working.
    if (repairs < 1 && diagnosis?.kind === "stray_extension_frame") {
      const removed = await evictForeignFrames(tabId, { keepManagers: false }).catch(() => 0);
      if (removed > 0) {
        recordExtensionFrameOutcome(tabId, "stray_extension_frame_evicted");
        engineDebug("debugger", "stray-extension-frame-evicted", { tab: tabId, removed });
        return attach(tabId, repairs + 1);
      }
    }
    // A login page whose manager frame genuinely blocks chrome.debugger.attach: a managed
    // profile's loopback DevTools endpoint can still drive the tab; a stock Chrome cannot.
    if (await useLoopback(tabId)) loopback = true;
    else throw await honestAttachBlock(tabId, error, diagnosis?.kind);
  }
  if (!loopback) leaveLoopback(tabId);
  forgetDebuggerBlock(tabId);
  trackBrowserActivity(tabId);
  await enablePage(tabId);
  armDiagnostics(tabId);
  void showAgentGlow(tabId);
  // DOM, Accessibility and focus turn on at first need. The diagnostics buffer is armed
  // here without Network; the first action enables Network and that traffic fills the buffer.
  for (const listener of attachListeners)
    await Promise.resolve(listener(tabId)).catch(() => undefined);
}

/**
 * Page.enable gets 25 s, not the attach class's 10 s: a new background tab's renderer can
 * cold-start slowly, and cutting the enable at 10 s marked a working tab unresponsive. The
 * wake-and-retry below stays bounded (two 25 s windows at most) and still fails clean.
 */
export const PAGE_ENABLE_TIMEOUT_MS = 25_000;

/** Page.enable, waking a tab Chrome froze when it does not answer in time. */
async function enablePage(tabId: number): Promise<void> {
  const enable = { label: "enablePage", cls: "attach", ms: PAGE_ENABLE_TIMEOUT_MS } as const;
  try {
    await send({ tabId }, "Page.enable", undefined, enable);
    return;
  } catch (error) {
    if (!String(error).includes("TAB_UNRESPONSIVE")) throw error;
  }
  // The hung Page.enable still owns the tab. The wake has to go out anyway.
  await sendWake(
    { tabId },
    "Page.setWebLifecycleState",
    { state: "active" },
    { label: "enablePage" },
  ).catch(() => undefined);
  await send({ tabId }, "Page.enable", undefined, enable);
}

/**
 * Whether a tab is the active (selected) tab of its window. Persistent focus emulation is
 * gated on this: a background tab left thinking it is focused is a stealth tell, and only an
 * action-scoped bracket (withFocusEmulation) may emulate focus on a background tab, for the
 * duration of that action alone. Unknown tabs fail open to the bracketed behavior.
 */
export async function tabActiveForFocus(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get?.(tabId).catch(() => undefined);
  return tab?.active ?? true;
}

function detach(tabId: number): Promise<void> {
  const prior = closing.get(tabId);
  if (prior) return prior;
  const entry = attachments.get(tabId);
  forget(tabId);
  if (!entry) return Promise.resolve();
  const work = entry.attached
    .then(
      async () => {
        await restoreBrowserViewport(tabId);
        // Immediate, issued before the hang-up below: a hidden tab frozen by the detach must
        // not strand a fading/glide-home host. Fire-and-forget: a scripting call that never
        // answers must not hold the detach hostage.
        void removeAgentCursor(tabId, true);
        await send(
          { tabId },
          "Emulation.setFocusEmulationEnabled",
          { enabled: false },
          { label: "detach" },
        ).catch(() => undefined);
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
      },
      // A failed attach still leaves nothing of ours on screen: the cursor goes too.
      () => void removeAgentCursor(tabId, true),
    )
    .finally(() => {
      if (closing.get(tabId) === work) closing.delete(tabId);
    });
  closing.set(tabId, work);
  return work;
}
export async function reconnectBrowserSession(tabId: number): Promise<void> {
  await detach(tabId);
}
export async function restoreBrowserSessionOwners(): Promise<void> {
  await restoreBrowserOwners(owners);
}

const key = "graft-browser-owners";
let writes: Promise<unknown> = Promise.resolve();
export function persistBrowserOwners(owners: Map<number, string>): void {
  if (!chrome.storage?.session) return;
  const tabs = currentInventoryTabs();
  const records = [...owners].flatMap(([tabId, chatId]) => {
    const tab = tabs.find((item) => item.target.tabId === tabId);
    return tab ? [{ chatId, target: tab.target }] : [];
  });
  writes = writes
    .catch(() => undefined)
    .then(() => chrome.storage.session.set({ [key]: records }))
    .catch(() => undefined);
}
export async function restoreBrowserOwners(owners: Map<number, string>): Promise<void> {
  if (!chrome.storage?.session) return;
  const stored = (await chrome.storage.session.get(key))[key] as
    { chatId: string; target: unknown }[] | undefined;
  const tabs = currentInventoryTabs();
  for (const record of stored ?? []) {
    const tab = tabs.find((item) => JSON.stringify(item.target) === JSON.stringify(record.target));
    if (tab && !owners.has(tab.target.tabId)) {
      owners.set(tab.target.tabId, record.chatId);
    }
  }
}

const networkOn = new Set<number>();
const networkWanted = new Set<number>();
const networkFlight = new Map<number, Promise<void>>();

/** A write step wants Network. Enable runs after the debugger is attached, not before. */
export function wantNetwork(tabId: number): void {
  networkWanted.add(tabId);
}

/** Network at the first action (a click, a navigation), not at the first read and not at attach.
 * The tab is recorded only after Network.enable resolves. A failure stays unmarked and retries. */
export async function ensureNetwork(tabId: number): Promise<void> {
  if (networkOn.has(tabId)) return;
  const flight = networkFlight.get(tabId);
  if (flight) return flight;
  const work = enableNetwork(tabId).finally(() => {
    if (networkFlight.get(tabId) === work) networkFlight.delete(tabId);
  });
  networkFlight.set(tabId, work);
  return work;
}

async function enableNetwork(tabId: number): Promise<void> {
  const entry = attachments.get(tabId);
  if (!entry) return;
  try {
    await entry.attached;
  } catch {
    return;
  }
  if (networkOn.has(tabId) || attachments.get(tabId) !== entry) return;
  try {
    await send({ tabId }, "Network.enable", undefined, { label: "ensureNetwork" });
  } catch {
    return;
  }
  if (attachments.get(tabId) === entry) networkOn.add(tabId);
}

/** Focus emulation for one action, then off. A tab is not left looking focused. */
export async function withFocusEmulation<T>(
  tabId: number | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (tabId === undefined) return work();
  await send(
    { tabId },
    "Emulation.setFocusEmulationEnabled",
    { enabled: true },
    { label: "withFocus" },
  ).catch(() => undefined);
  try {
    return await work();
  } finally {
    await send(
      { tabId },
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
      { label: "withFocus" },
    ).catch(() => undefined);
  }
}

const MIN_WIDTH = 1280;
const MIN_HEIGHT = 900;
const overridden = new Set<number>();
/** Device sizes the agent chose (page.emulate); they win over the background-tab viewport. */
const emulated = new Map<number, unknown>();

export function noteDeviceEmulation(tabId: number, method: string, params: unknown): void {
  if (method === "Emulation.setDeviceMetricsOverride") emulated.set(tabId, params);
  else if (method === "Emulation.clearDeviceMetricsOverride") emulated.delete(tabId);
}
/** A debugger detach clears the size Chrome holds for the session: a re-attach puts back the agent's. */
export async function reapplyDeviceEmulation(tabId: number): Promise<void> {
  const params = emulated.get(tabId);
  if (params === undefined) return;
  await send({ tabId }, "Emulation.setDeviceMetricsOverride", params as object, {
    label: "reapplyViewport",
  }).catch(() => undefined);
}
onBrowserDebuggerAttached(reapplyDeviceEmulation);
onEngineInstall(() => {
  chrome.tabs.onActivated?.addListener(({ tabId }) => void restoreBrowserViewport(tabId));
});
export async function ensureBrowserViewport(tabId: number): Promise<void> {
  if (emulated.has(tabId) || overridden.has(tabId)) return;
  const tab = await chrome.tabs.get?.(tabId).catch(() => undefined);
  if (!tab) return;
  if (tab.active || ((tab as chrome.tabs.Tab & { splitViewId?: number }).splitViewId ?? -1) >= 0) {
    await restoreBrowserViewport(tabId);
    return;
  }
  if (await sizeRealWindow(tab.windowId)) return;
  await send(
    { tabId },
    "Emulation.setDeviceMetricsOverride",
    {
      width: MIN_WIDTH,
      height: MIN_HEIGHT,
      // 0 keeps the screen's own pixel ratio: a forced 1 on a scaled display is a tell pages read.
      deviceScaleFactor: 0,
      mobile: false,
    },
    { label: "ensureBrowserViewport" },
  );
  overridden.add(tabId);
}

/** Sizes the real window. False when it cannot be (the caller may override the viewport). */
async function sizeRealWindow(windowId: number | undefined): Promise<boolean> {
  if (windowId === undefined || !chrome.windows?.get || !chrome.windows.update) return false;
  return withLock(`window:${windowId}`, () => resizeWindow(windowId));
}

async function resizeWindow(windowId: number): Promise<boolean> {
  const win = await chrome.windows.get(windowId).catch(() => undefined);
  if (!win) return false;
  if ((win.width ?? 0) >= MIN_WIDTH && (win.height ?? 0) >= MIN_HEIGHT) return true;
  try {
    await chrome.windows.update(windowId, {
      width: Math.max(win.width ?? 0, MIN_WIDTH),
      height: Math.max(win.height ?? 0, MIN_HEIGHT),
    });
    const after = await chrome.windows.get(windowId);
    return (after.width ?? 0) >= MIN_WIDTH && (after.height ?? 0) >= MIN_HEIGHT;
  } catch {
    return false;
  }
}
export async function restoreBrowserViewport(tabId: number): Promise<void> {
  // Tab activation fires this on every switch. Sending a clear when no override was ever set is a
  // pointless CDP call that fails on many tabs and shows up as a doctor failure count.
  if (emulated.has(tabId) || !overridden.has(tabId)) return;
  overridden.delete(tabId);
  await send({ tabId }, "Emulation.clearDeviceMetricsOverride", undefined, {
    label: "restoreBrowserViewport",
  }).catch(() => undefined);
}

const chatEpochs = new Map<string, number>();
const requestEpochs = new Map<string, number>();

export function releaseBrowserExecutor(): void {
  for (const [chatId, epoch] of chatEpochs) chatEpochs.set(chatId, epoch + 1);
  void releaseBrowserSessions();
}
export function handleBrowserRelease(candidate: unknown): boolean {
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "kind" in candidate &&
    candidate.kind === "browser.tidy"
  ) {
    void tidyAllChatTabs();
    return true;
  }
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !("kind" in candidate) ||
    candidate.kind !== "browser.release" ||
    !("chatId" in candidate) ||
    typeof candidate.chatId !== "string"
  )
    return false;
  chatEpochs.set(candidate.chatId, (chatEpochs.get(candidate.chatId) ?? 0) + 1);
  void releaseBrowserSessions(candidate.chatId, "reset" in candidate && candidate.reset === true);
  // The end of a run: close the tabs it no longer needs.
  // A finished routine check: none of its tabs outlive it, even after a timeout.
  if ("closeAll" in candidate && candidate.closeAll === true) void resetChatTabs(candidate.chatId);
  else if ("tidy" in candidate && candidate.tidy === true) void tidyChatTabs(candidate.chatId);
  return true;
}
export function registerBrowserRequest(request: BrowserExecutorRequest): void {
  const epoch = chatEpochs.get(request.chatId) ?? 0;
  chatEpochs.set(request.chatId, epoch);
  requestEpochs.set(request.requestId, epoch);
}
export function assertRequestActive(request: BrowserExecutorRequest): void {
  if (requestEpochs.get(request.requestId) !== chatEpochs.get(request.chatId))
    throw new Error("RUN_RESET");
}
export function completeBrowserRequest(request: BrowserExecutorRequest): void {
  requestEpochs.delete(request.requestId);
}
