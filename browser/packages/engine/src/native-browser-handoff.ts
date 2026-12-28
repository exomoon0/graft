import type { HandoffMeta } from "@browserkit/protocol";
import { currentHandoffMode, engineConfig } from "./engine-config.js";
import { engineDebug } from "./native-debug-log.js";
import { switchToForeground } from "./native-browser-focus-notice.js";
import { guardAgentTab } from "./native-browser-tab-cleanup.js";
import { onEngineInstall } from "./native-engine-install.js";
import { handoffActive } from "./native-browser-control.js";
import { hideHandoffAsk, showHandoffAsk } from "./native-browser-ask.js";
import { showAgentBadge, showAgentNeeds, tabRecording } from "./native-browser-cursor.js";
import {
  beginHandoff,
  endHandoff,
  handoffFor,
  pendingHandoffs,
} from "./native-browser-handoff-state.js";
import { refreshInventoryTab } from "./native-inventory-client.js";
import { browserSessionOwner } from "./native-browser-session.js";
import { handoffAnswerType, protectTypedAnswer } from "./handoff-protected.js";
import { ownerTitle } from "./native-browser-owner.js";
import {
  classifyHandoffCategory,
  cleanOneLine,
  handoffReasonLabel,
  safeOrigin,
  type HandoffCategory,
  type HandoffMode,
} from "./native-browser-handoff-mode.js";
import {
  forgetPendingHandoff,
  handoffNotificationId,
  handoffRecordId,
  listPendingHandoffRecords,
  notifyPendingHandoff,
  openPendingHandoff,
  openPendingHandoffForNotification,
  pendingHandoffRecord,
  rememberPendingHandoff,
  restorePendingHandoffs,
  type PendingHandoffRecord,
} from "./native-browser-handoff-inbox.js";
import { hideSecrets } from "./native-browser-secrets.js";
import {
  gateCleared,
  gateNotification,
  type GateSignals,
  type HumanGate,
} from "./native-browser-handoff-gates.js";
import { gateInTab } from "./native-browser-handoff-gates-runtime.js";
import { publishBrowserEvent } from "./native-browser-events.js";
import {
  forgetApprovedOrder,
  orderChangeForHandoff,
  rememberApprovedOrder,
} from "./native-browser-order-guard.js";

export { handoffFor };

// Hand-off: the agent pauses and asks the user to do something in the real tab (sign in, 2FA,
// pick an option). The cursor points at the element when one is given, a 1px ochre ring marks it,
// and one obsidian card 12px beside the ring carries the request with I'm done and Skip. With
// the side panel open in that window the panel's card owns the controls and the page shows only
// the ring; the cell waits until one is clicked. Login flows
// navigate, so the pill and the ask are shown again on each new document. The typed answer lives
// in the isolated world (native-browser-ask.ts), never where the page can read or forge it. A
// system notification is sent only when the user cannot see the tab (its window is not in front,
// or the tab is being recorded, when the page shows nothing of ours); the chat's card carries it.
const POLL_MS = 600;
const MAX_WAIT_MS = 30 * 60_000;

/** What a hand-off wait resolves to: done, cancelled, a choice, or a quiet structured blocker. */
export type HandoffOutcome = "done" | "cancelled" | { choice: string } | HandoffBlocked;
export interface HandoffBlocked {
  blocked: true;
  reason: "handoff_pending";
  mode: "quiet";
  requestId: string;
  tabId: number;
  message: string;
  category: HandoffCategory;
  origin: string;
  kind?: string;
  actionLabel?: string;
}
export type HandoffAnswerResult = HandoffOutcome | { answer: string };

function validChoice(tabId: number, value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const choice = value.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!choice) return undefined;
  const allowed = handoffFor(tabId)?.choices;
  if (allowed?.length && !allowed.includes(choice)) return undefined;
  return choice;
}

// Answers given from the chat's hand-off card or from the cursor's ask, keyed by tab; the next
// poll picks them up.
const answers = new Map<number, HandoffOutcome>();
// Quiet (unattended) hand-offs return a structured blocker without a wait loop. Their pending
// record stays durable until answered/dismissed, the tab closes, or its TTL expires.
const quietHandoffs = new Map<number, ReturnType<typeof setTimeout>>();

function clearQuietHandoff(tabId: number): void {
  const timer = quietHandoffs.get(tabId);
  if (timer !== undefined) clearTimeout(timer);
  quietHandoffs.delete(tabId);
}

function finishQuietHandoff(tabId: number): void {
  clearQuietHandoff(tabId);
  if (!handoffFor(tabId)) return;
  endHandoff(tabId);
  answers.delete(tabId);
  typed.delete(tabId);
  guardAgentTab(tabId, false);
  handoffActive(tabId, false);
  publish(tabId);
}

function answerQuietFromUser(tabId: number, answer: "done" | "cancelled"): void {
  finishQuietHandoff(tabId);
  void forgetPendingHandoff(tabId).catch(() => undefined);
}

/** User action from the compact popup list: Resume (done) or Dismiss (cancelled). */
async function resolvePendingFromUser(
  id: unknown,
  answer: "done" | "cancelled",
): Promise<{ ok: boolean; code?: string }> {
  if (typeof id !== "string" || !id) return { ok: false, code: "INVALID_ID" };
  await listPendingHandoffRecords().catch(() => []);
  const record = pendingHandoffRecord(id);
  if (!record) return { ok: false, code: "NOT_PENDING" };
  if (handoffFor(record.tabId)) {
    handleHandoffAnswer({
      kind: "browser.code.handoff-answer",
      tabId: record.tabId,
      answer,
    });
    if (quietHandoffs.has(record.tabId)) answerQuietFromUser(record.tabId, answer);
  }
  await forgetPendingHandoff(record.id).catch(() => undefined);
  return { ok: true };
}

onEngineInstall(() => {
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || message?.kind !== "graft.handoff.answer") return;
    // The ask includes its tab; the chat's hand-off card names the target too. Only fall back to
    // the sender's tab when the message carries none (a card in a chat tab must not answer for
    // the chat tab itself).
    const tabId = Number.isSafeInteger(message.tabId) ? message.tabId : sender.tab?.id;
    if (tabId === undefined) return;
    if (quietHandoffs.has(tabId) && (message.answer === "done" || message.answer === "cancelled")) {
      answerQuietFromUser(tabId, message.answer);
      return;
    }
    if (message.answer === "done" || message.answer === "cancelled")
      answers.set(tabId, message.answer);
    else if (message.answer && typeof message.answer.choice === "string") {
      const choice = validChoice(tabId, message.answer.choice);
      if (choice) answers.set(tabId, { choice });
    } else if (message.answer && typeof message.answer.answer === "string") {
      typed.set(tabId, message.answer.answer.slice(0, 2000));
      answers.set(tabId, "done");
    }
  });
  // The side panel's "Waiting on you" list: every hand-off pending in this browser.
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.kind === "graft.handoff.pending") {
      void waitingList().then(reply, () => reply([]));
      return true;
    }
    if (message?.kind === "graft.handoff.list") {
      void listPendingHandoffRecords().then(
        (rows) => reply(rows.map(popupRecord)),
        () => reply([]),
      );
      return true;
    }
    if (message?.kind === "graft.handoff.open") {
      void openPendingHandoff(String(message.id ?? "")).then(
        (result) => reply(result),
        () => reply({ ok: false, code: "FAILED" }),
      );
      return true;
    }
    if (message?.kind === "graft.handoff.resume") {
      void resolvePendingFromUser(message.id, "done").then(
        (result) => reply(result),
        () => reply({ ok: false, code: "FAILED" }),
      );
      return true;
    }
    if (message?.kind === "graft.handoff.dismiss") {
      void resolvePendingFromUser(message.id, "cancelled").then(
        (result) => reply(result),
        () => reply({ ok: false, code: "FAILED" }),
      );
      return true;
    }
    return;
  });
  // A closed tab ends its hand-off as cancelled; the wait loop picks the answer up. Its durable
  // popup record and badge also clear immediately, including after a worker restart.
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearQuietHandoff(tabId);
    void forgetPendingHandoff(tabId).catch(() => undefined);
    if (!handoffFor(tabId)) return;
    answers.set(tabId, "cancelled");
    endHandoff(tabId);
    publish(tabId);
  });
  void restorePendingHandoffs().catch(() => undefined);
  chrome.runtime.onStartup?.addListener?.(
    () => void restorePendingHandoffs().catch(() => undefined),
  );
  chrome.runtime.onInstalled?.addListener?.(
    () => void restorePendingHandoffs().catch(() => undefined),
  );
});

/** What the popup renders: safe fields only, never full URLs or internal verification state. */
function popupRecord(record: PendingHandoffRecord): Record<string, unknown> {
  return {
    id: record.id,
    tabId: record.tabId,
    startedAt: record.startedAt,
    expiresAt: record.expiresAt,
    origin: record.origin,
    site: safeOrigin(record.origin).replace(/^https?:\/\//, ""),
    agent: record.agent ?? record.chatId ?? "",
    reason: record.reason,
    message: cleanOneLine(hideSecrets(record.message), 300),
    ...(record.kind ? { kind: record.kind } : {}),
    ...(record.actionLabel ? { actionLabel: record.actionLabel } : {}),
    ...(record.choices?.length ? { choices: record.choices } : {}),
  };
}

/**
 * Core answers a hand-off for the user: `graft attention resolve <id>` or Done in another surface
 * marks it done (or dismissed), and the waiting cell resumes as if the card's button was clicked.
 * The focus frame (Hand Back) routes here too, so the code host keeps one hand-off entry point.
 */
export function handleHandoffAnswer(candidate: unknown): boolean {
  const frame = candidate as { kind?: unknown; tabId?: unknown; answer?: unknown } | null;
  if (frame?.kind === "browser.code.handoff-focus") return handleHandoffFocus(candidate);
  if (frame?.kind !== "browser.code.handoff-answer") return false;
  const tabId = Number(frame.tabId);
  if (!Number.isSafeInteger(tabId) || !handoffFor(tabId)) return true;
  if (quietHandoffs.has(tabId)) {
    if (frame.answer === "done" || frame.answer === "cancelled")
      answerQuietFromUser(tabId, frame.answer);
    return true;
  }
  if (frame.answer === "done" || frame.answer === "cancelled") answers.set(tabId, frame.answer);
  else if (frame.answer && typeof frame.answer === "object") {
    const choice = validChoice(tabId, (frame.answer as { choice?: unknown }).choice);
    if (choice) answers.set(tabId, { choice });
  }
  return true;
}

/**
 * The user asked from the approvals inbox to be handed back to a pending hand-off's tab: bring
 * it forward (the explicit foreground path, banner included) and keep waiting — the send that
 * ends the wait is still Done/Cancel on the tab's own card, or an answer from the inbox.
 */
export function handleHandoffFocus(candidate: unknown): boolean {
  const frame = candidate as { kind?: unknown; tabId?: unknown } | null;
  if (frame?.kind !== "browser.code.handoff-focus") return false;
  const tabId = Number(frame.tabId);
  const pending = Number.isSafeInteger(tabId) ? handoffFor(tabId) : undefined;
  if (!pending) return true;
  void chrome.tabs
    .get(tabId)
    .then((tab) => {
      const expected = safeOrigin(pending.expectedOrigin) || safeOrigin(pending.expectedUrl);
      const live = safeOrigin(tab.url);
      if (expected && live && live !== expected) return;
      return switchToForeground(tabId, tab.windowId, "explicit", pending.message);
    })
    .catch(() => undefined);
  return true;
}

/** The pending hand-offs with their page's safe origin, agent/task and plain reason, oldest first. */
export async function waitingList(): Promise<
  {
    tabId: number;
    requestId: string;
    message: string;
    startedAt: number;
    kind?: string;
    site: string;
    origin: string;
    agent?: string;
    category: HandoffCategory;
    reason: string;
    choices?: string[];
  }[]
> {
  const rows = [];
  for (const item of pendingHandoffs().sort((a, b) => a.startedAt - b.startedAt)) {
    const tab = await chrome.tabs.get(item.tabId).catch(() => undefined);
    let site = "";
    try {
      site = new URL(tab?.url ?? "").hostname.replace(/^www\./, "");
    } catch {
      site = "";
    }
    const category = classifyHandoffCategory({
      kind: item.kind,
      actionLabel: item.actionLabel,
      order: item.order,
      confirmation: item.confirmation,
    });
    const agent = item.chatId ? ownerTitle(item.chatId) : undefined;
    rows.push({
      tabId: item.tabId,
      requestId: handoffRecordId(item.tabId, item.startedAt),
      message: item.message.slice(0, 300),
      startedAt: item.startedAt,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.choices?.length ? { choices: item.choices } : {}),
      site,
      origin: safeOrigin(tab?.url ?? item.expectedUrl ?? item.expectedOrigin),
      ...(agent ? { agent } : {}),
      category,
      reason: handoffReasonLabel(category, { kind: item.kind, actionLabel: item.actionLabel }),
    });
  }
  return rows;
}

// What the user typed into the cursor's ask instead of acting in the tab, kept for the hand-off's
// caller (bu.handoff returns it) until it is taken.
const typed = new Map<number, string>();
function takeTypedAnswer(tabId: number): string | undefined {
  const answer = typed.get(tabId);
  typed.delete(tabId);
  return answer;
}

/**
 * A hand-off the user answered by typing into the cursor returns that text; a sign-in hand-off's
 * text is a secret and comes back only as a protected handle bound to the tab's origin and field.
 */
export async function answeredHandoff(
  tabId: number,
  outcome: HandoffOutcome,
  protect: { meta?: HandoffMeta; field?: unknown } = {},
): Promise<HandoffAnswerResult> {
  if (typeof outcome === "object") {
    takeTypedAnswer(tabId);
    return outcome;
  }
  const answer = outcome === "done" ? takeTypedAnswer(tabId) : undefined;
  if (answer === undefined) return outcome;
  const meta = protect.meta ?? {};
  if (handoffAnswerType(meta) === "text") return { answer };
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? "";
  return { answer: protectTypedAnswer(answer, meta, { url, field: protect.field }) };
}

/**
 * Whether Graft's side panel is open in this window. The panel's own hand-off card then owns the
 * controls, so the page draws only the ring (one owner per state).
 */
export async function sidePanelOpen(windowId: number): Promise<boolean> {
  const runtime = chrome.runtime as typeof chrome.runtime & {
    getContexts?: (filter: {
      contextTypes: string[];
      windowIds?: number[];
    }) => Promise<{ windowId: number }[]>;
  };
  if (typeof runtime.getContexts !== "function") return false;
  const contexts = await runtime
    .getContexts({ contextTypes: ["SIDE_PANEL"], windowIds: [windowId] })
    .catch(() => []);
  return contexts.length > 0;
}

/** Whether the user can see the tab now: active in a focused window, and not being recorded. */
async function userSees(tabId: number, windowId: number): Promise<boolean> {
  if (tabRecording(tabId)) return false;
  const window = await chrome.windows.get(windowId).catch(() => undefined);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  return Boolean(window?.focused && window.state !== "minimized" && tab?.active);
}

/** Keep the request and its ask up across a login flow's navigations. */
function followNavigation(
  tabId: number,
  message: string,
  spotlight?: { x: number; y: number; width: number; height: number },
  meta: HandoffMeta = {},
): (details: { tabId: number; frameId: number }) => void {
  const point = spotlight
    ? {
        x: Math.round(spotlight.x + spotlight.width / 2),
        y: Math.round(spotlight.y + spotlight.height / 2),
      }
    : undefined;
  return (details) => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    showAgentNeeds(tabId, message, spotlight, meta, handoffFor(tabId)?.startedAt);
    void chrome.tabs.get(tabId).then(
      async (tab) => {
        if (await sidePanelOpen(tab.windowId)) return;
        await showHandoffAsk(tabId, point, meta, {
          ...(spotlight ? { box: spotlight } : {}),
          message,
        });
      },
      () => undefined,
    );
  };
}

export interface HandOffToUserOptions {
  /**
   * When `active()` turns false (for example an invoking `graft repl --timeout`), return true
   * to keep the pending approval entry alive until its TTL expires, the user answers, or the
   * tab closes instead of clearing it immediately.
   */
  keepPendingWhenInactive?: () => boolean;
}

export async function handOffToUser(
  tabId: number,
  message: string,
  active: () => boolean,
  spotlight?: { x: number; y: number; width: number; height: number },
  meta: HandoffMeta = {},
  startedAt?: number,
  options: HandOffToUserOptions = {},
): Promise<HandoffOutcome> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) throw new Error("TARGET_LOST");
  // One record per tab, cleared in the single finally below (quiet hand-offs keep their durable
  // record until answered, dismissed, tab close or TTL).
  const owner = browserSessionOwner(tabId);
  const previousTotal = orderChangeForHandoff(tabId, meta.order);
  const expectedOrigin = originOfUrl(tab.url);
  const start = startedAt ?? Date.now();
  const status = beginHandoff(tabId, message, start, {
    ...(meta.kind ? { kind: meta.kind } : {}),
    ...(owner ? { chatId: owner } : {}),
    ...(meta.order ? { order: meta.order } : {}),
    ...(previousTotal ? { previousTotal } : {}),
    ...(meta.actionLabel ? { actionLabel: meta.actionLabel } : {}),
    ...(meta.expectedAccount ? { expectedAccount: meta.expectedAccount } : {}),
    ...(meta.confirmation ? { confirmation: meta.confirmation } : {}),
    ...(meta.choices?.length ? { choices: meta.choices } : {}),
    ...(tab.url ? { expectedUrl: tab.url } : {}),
    ...(expectedOrigin ? { expectedOrigin } : {}),
  });
  const category = classifyHandoffCategory({
    kind: meta.kind,
    actionLabel: meta.actionLabel,
    order: meta.order,
    confirmation: meta.confirmation,
  });
  const agent = owner ? ownerTitle(owner) : undefined;
  const record = await rememberPendingHandoff({
    id: handoffRecordId(tabId, status.startedAt),
    tabId,
    startedAt: status.startedAt,
    expiresAt: status.startedAt + MAX_WAIT_MS,
    message: cleanOneLine(message, 300) || "Graft needs you",
    category,
    reason: handoffReasonLabel(category, { kind: meta.kind, actionLabel: meta.actionLabel }),
    ...(meta.kind ? { kind: meta.kind } : {}),
    origin: safeOrigin(tab.url),
    ...(expectedOrigin ? { expectedOrigin } : {}),
    ...(tab.url ? { expectedUrl: tab.url } : {}),
    ...(owner ? { chatId: owner } : {}),
    ...(agent ? { agent } : {}),
    ...(meta.actionLabel ? { actionLabel: meta.actionLabel } : {}),
    ...(meta.choices?.length ? { choices: meta.choices } : {}),
  });
  answers.delete(tabId);
  typed.delete(tabId);
  publish(tabId);
  const mode = await currentHandoffMode();
  if (mode === "quiet") {
    clearQuietHandoff(tabId);
    const timer = setTimeout(() => answerQuietFromUser(tabId, "cancelled"), MAX_WAIT_MS + 25);
    (timer as { unref?: () => void }).unref?.();
    quietHandoffs.set(tabId, timer);
    guardAgentTab(tabId, true);
    handoffActive(tabId, true);
    return {
      blocked: true,
      reason: "handoff_pending",
      mode: "quiet",
      requestId: record.id,
      tabId,
      message: record.message,
      category,
      origin: record.origin,
      ...(meta.kind ? { kind: meta.kind } : {}),
      ...(meta.actionLabel ? { actionLabel: meta.actionLabel } : {}),
    };
  }
  let keepPending = false;
  try {
    const result = await waitOnUser(
      tabId,
      tab,
      message,
      active,
      status.startedAt,
      spotlight,
      meta,
      mode,
      record,
      options,
    );
    keepPending = result.keepPending === true;
    if (result.outcome === "done" && meta.order && !result.auto)
      rememberApprovedOrder(tabId, meta.order);
    else if (result.outcome === "cancelled" && meta.order && !keepPending)
      forgetApprovedOrder(tabId);
    return result.outcome;
  } finally {
    if (keepPending) {
      // The caller timed out (e.g. `graft repl --timeout`), not the human: keep the approval
      // entry alive until the hand-off TTL expires, the user answers it, or the tab closes.
      clearQuietHandoff(tabId);
      const remainingMs = Math.max(0, record.expiresAt - Date.now()) + 25;
      const timer = setTimeout(() => answerQuietFromUser(tabId, "cancelled"), remainingMs);
      (timer as { unref?: () => void }).unref?.();
      quietHandoffs.set(tabId, timer);
    } else {
      endHandoff(tabId);
      publish(tabId);
      void forgetPendingHandoff(record.id).catch(() => undefined);
    }
  }
}

/** Sends the tab's inventory row again, so the daemon sees the hand-off start and end. */
function publish(tabId: number): void {
  void Promise.resolve()
    .then(() => refreshInventoryTab(tabId))
    .catch(() => undefined);
}

async function waitOnUser(
  tabId: number,
  tab: chrome.tabs.Tab,
  message: string,
  active: () => boolean,
  startedAt: number,
  spotlight: { x: number; y: number; width: number; height: number } | undefined,
  meta: HandoffMeta,
  mode: HandoffMode,
  record: PendingHandoffRecord,
  options: HandOffToUserOptions = {},
): Promise<{ outcome: HandoffOutcome; auto: boolean; keepPending?: boolean }> {
  engineDebug("handoff", "start", { tab: tabId, window: tab.windowId });
  // Notification-first by default: the tab stays where it is. Only the explicit `focus` setting
  // brings it to the front, with its banner saying why.
  if (mode === "focus") {
    await switchToForeground(tabId, tab.windowId, "handoff", message);
    engineDebug("handoff", "focused", { tab: tabId });
  }
  const seen = await userSees(tabId, tab.windowId);
  engineDebug("handoff", "visibility", { tab: tabId, seen });
  // A passkey, an SMS-only code, a captcha or a final payment confirmation gets a structured
  // payload (gate, site, target, what to do, auto-resume) beside the plain hand-off: it drives the
  // notification and is published on the tab's event stream for a listener.
  const detected = await gateInTab(tabId).catch(() => undefined);
  const site = siteOfUrl(tab.url);
  const gatePayload = detected
    ? gateNotification(detected.gate, {
        message,
        ...(site ? { site } : {}),
        ...(spotlight
          ? {
              target: {
                x: Math.round(spotlight.x + spotlight.width / 2),
                y: Math.round(spotlight.y + spotlight.height / 2),
              },
            }
          : {}),
      })
    : undefined;
  if (gatePayload) publishBrowserEvent(tabId, "handoff", gatePayload.event);
  if (!seen)
    void notifyPendingHandoff(record, {
      mode,
      desktopEnabled: await engineConfig.handoffNotifications().catch(() => true),
    }).catch(() => undefined);
  const gate = detected?.gate;
  const firstSignals = detected?.signals;
  let lastGateProbe = Date.now();
  const deadline = Date.now() + MAX_WAIT_MS;
  guardAgentTab(tabId, true);
  handoffActive(tabId, true);
  // The cursor's pill needs the page; the card, the chat and the notification do not, so a tab
  // the debugger cannot reach (another extension holds it, a challenge page) still hands off.
  try {
    showAgentNeeds(tabId, message, spotlight, meta, startedAt);
  } catch (error) {
    engineDebug("handoff", "no-pill", { tab: tabId, error: String(error) });
  }
  const follow = followNavigation(tabId, message, spotlight, meta);
  chrome.webNavigation.onCommitted.addListener(follow);
  if (!(await sidePanelOpen(tab.windowId)))
    void showHandoffAsk(
      tabId,
      spotlight
        ? {
            x: Math.round(spotlight.x + spotlight.width / 2),
            y: Math.round(spotlight.y + spotlight.height / 2),
          }
        : undefined,
      meta,
      { ...(spotlight ? { box: spotlight } : {}), message },
    );
  engineDebug("handoff", "shown", { tab: tabId });
  // Cliff-edge approvals, orders and explicit commitments never auto-resume: only the person's
  // own Done/Resume approves them, never a URL change or disappearing gate wording.
  const autoResumeAllowed =
    gate?.autoResume === true &&
    meta.kind !== "cliff-edge" &&
    !meta.order &&
    !meta.actionLabel &&
    !meta.confirmation;
  let preservePending = false;
  try {
    while (active() && Date.now() < deadline) {
      const answered = answers.get(tabId);
      if (answered) return { outcome: answered, auto: false };
      if (!handoffFor(tabId)) return { outcome: "cancelled", auto: false };
      if (!(await chrome.tabs.get(tabId).catch(() => undefined))) throw new Error("TARGET_LOST");
      // A human-only gate resumes by itself the moment its markup and wording are gone (or the
      // page moved on), so the user does not have to press Done after clearing it.
      if (autoResumeAllowed && firstSignals && Date.now() - lastGateProbe >= 1_800) {
        lastGateProbe = Date.now();
        const after = await gateInTab(tabId)
          .then((detectedNow) => detectedNow?.signals)
          .catch(() => undefined);
        if (gateCleared(gate, firstSignals, after)) return { outcome: "done", auto: true };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (
      !active() &&
      !answers.get(tabId) &&
      handoffFor(tabId) &&
      Date.now() < deadline &&
      options.keepPendingWhenInactive?.() === true
    ) {
      preservePending = true;
      return { outcome: "cancelled", auto: false, keepPending: true };
    }
    return { outcome: "cancelled", auto: false };
  } finally {
    chrome.webNavigation.onCommitted.removeListener(follow);
    engineDebug("handoff", "end", { tab: tabId, ms: Date.now() - startedAt });
    if (!preservePending) {
      guardAgentTab(tabId, false);
      handoffActive(tabId, false);
    }
    void hideHandoffAsk(tabId);
    showAgentNeeds(tabId, null);
    answers.delete(tabId);
    if (!preservePending)
      void chrome.notifications.clear(handoffNotificationId(record)).catch(() => undefined);
  }
}

onEngineInstall(() => {
  // A notification click (or its Open tab button) only opens the exact verified tab on the user's
  // explicit click. It never answers, resumes or approves the hand-off.
  const openFromNotification = (id: string): void => {
    if (!id.startsWith("graft-handoff-")) return;
    void openPendingHandoffForNotification(id).catch(() => undefined);
  };
  chrome.notifications.onClicked.addListener(openFromNotification);
  // The "Open tab" button: Chrome sends button clicks to their own listener, not onClicked.
  if (chrome.notifications.onButtonClicked)
    chrome.notifications.onButtonClicked.addListener((id) => openFromNotification(id));
});

function siteOfUrl(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "").hostname.replace(/^www\./, "") || undefined;
  } catch {
    return undefined;
  }
}

function originOfUrl(url: string | undefined): string | undefined {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}
