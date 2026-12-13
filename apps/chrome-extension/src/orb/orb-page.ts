import { createElement, type ReactNode } from "react";
import type { PiEntryDto, PiSessionEventDto } from "@graft/protocol";
import {
  WRONG_FOLLOW_UP,
  attachFooter,
  logApiWrites,
  mountGraftUi,
  runCardOf,
  type AnswerOffer,
} from "@graft/ui";
import { framedInPage } from "../extension-frame.js";
import { openExtensionChat } from "../ui-connection.js";
import { watchChatRunState } from "../chat-run-state.js";
import { sidePanelSelectionKey } from "../sidebar-selection.js";
import { markSeen, setNeeds } from "./orb-control.js";
import { filmBeat, watchFilm } from "./orb-film.js";
import {
  CURSOR_STOP,
  ORB_JUMP_TAB,
  ORB_RUN_TABS,
  ORB_TO_PANEL,
  liveRunVisual,
  runVisualKey,
  type OrbToContent,
  type OrbVerify,
  type OrbVisualState,
} from "./orb-messages.js";
import {
  applyEvent,
  boxLine,
  cursorSteps,
  initialRun,
  runDone as done,
  spotlightBox,
  type OrbRun,
} from "./orb-run.js";
import { OrbSession } from "./orb-session.js";
import { loadOrbModels, selectOrbModel, selectOrbThinking } from "./orb-models.js";
import { SEND_HOLD_MS, escapeAction, sameBoxLine, sameFooter } from "./orb-box-rules.js";
import { loadDraft, rememberChat, rememberedChat, saveDraft, watchPanel } from "./orb-box-sync.js";
import { playSound } from "./orb-sounds.js";
import { OrbBox, islandState, type OrbTab, type OrbViewModel } from "./orb-view.js";
import { BoxMode, boxLayout, measureBox } from "./orb-page-box.js";
import { describeTab } from "./orb-tab-info.js";
import { localOfferAction } from "../offer-actions.js";
import { reportWrongInput } from "../answer-offer.js";
import { openManage } from "../manage-tab.js";
import { installBrowserPreview } from "../chat-browser-preview.js";
import type { OrbShown } from "./orb-messages.js";
import { instantPrompt, type InstantAction } from "./orb-instant.js";
import { retireHint, takeHint } from "./orb-hint.js";
import {
  applySummon,
  askSummon,
  loadLearning,
  loadXray,
  receiptOf,
  removeTarget,
  toggleLearning,
  type SiteUx,
} from "./orb-site-ux.js";

// orb.html: the cursor's one box. Framed by the content script. Starts the chat (or sends the
// next message in it), folds to the working bar beside the cursor, and keeps following the chat's
// events to drive it; the bar opens the live transcript in place, and ↗ moves it to the side
// panel. Each tab's
// cursor keeps its own chat, scoped to that tab: a tab that never had one starts fresh (another
// tab's chat is never pulled across), so a message never lands in work running in another tab.
// The switcher shows another chat; + starts a new one.

const params = new URLSearchParams(location.search);
const tabId = Number(params.get("tabId"));
const viewId = crypto.randomUUID();
const root = document.getElementById("root") as HTMLElement;
const model: OrbViewModel = {
  host: "",
  chatId: undefined,
  notice: "",
  ask: "",
  busy: false,
  learning: false,
  chats: [],
  context: [],
  tabChoices: null,
  running: new Set(),
  needs: new Set(),
};
const TAB_CHAT = "graft-orb-chat:" + tabId;
let run: OrbRun | undefined;
let userControl = false;
let lastVisual = "";
let lastState = "";
let sentActions = 0;
let update: ((next: ReactNode) => void) | undefined;
/** The chat shown came from another tab's orb, not this tab's own. */
let borrowed = false;
let bootedAt = Number.POSITIVE_INFINITY;

const session = new OrbSession(tabId, {
  event: (event) => {
    box.transcript.apply(event);
    onEvent(event);
  },
  snapshot: (entries, runState) => onSnapshot(entries, runState),
  closed: () => void reconnectSession(),
});
let reconnecting = false;
/** The receipt's short form stays on the minimised pill this long after a run ends. */
const RECEIPT_PILL_MS = 6000;
/** How long a stop waits for the daemon to settle the run before the box settles it itself. */
const STOP_SETTLE_MS = 3000;
let receiptUntil = 0;
let receiptPillShown = false;
const box = new BoxMode({
  tabId,
  model,
  render: () => render(),
  toContent: (message) => toContent(message),
});
const ux: SiteUx = {
  tabId,
  model,
  session,
  render: () => render(),
  notice: (text) => notice(text),
  toContent: (message) => toContent(message),
};

void boot();
// Work in another tab shows its live tile in the box; work on this tab shows none.
installBrowserPreview(() => model.chatId);

async function boot(): Promise<void> {
  // Framed by the content script on an http(s) page. A top-level open, or a frame without the
  // one-time nonce for this tab, stays blank.
  if (!framedInPage()) return;
  const verify: OrbVerify = { kind: "graft.orb.verify", tabId, nonce: location.hash.slice(1) };
  history.replaceState(null, "", location.pathname + location.search);
  const verified = (await chrome.runtime.sendMessage(verify).catch(() => null)) as {
    ok?: boolean;
  } | null;
  // Only the content script for this tab may show the orb; anything else gets a blank frame.
  if (!Number.isSafeInteger(tabId) || !verified?.ok) return;
  document.body.hidden = false;
  const own = await tabInfo(tabId);
  model.host = own?.host ?? "";
  model.context = own ? [own] : [];
  model.draft = await loadDraft(tabId);
  render();
  void loadLearning(ux);
  void askSummon(ux);
  void countHint();
  listen();
  sendPrefs();
  // A run going on in this tab keeps its pill through the page load (the worker already painted
  // it); only a tab with nothing running starts at Listening.
  const running = await keptRun();
  if (!running) visual("listening", "Listening");
  focusPrompt();
  watchChatRunState((state) => {
    model.running = state.running;
    model.needs = state.needs;
    render();
  });
  watchFilm();
  await connectSession();
  void loadOrbModels(session, model, render);
  void loadChats();
  void loadXray(ux);
  chrome.storage.session.onChanged.addListener((changes) => {
    const handed = changes[TAB_CHAT]?.newValue;
    if (typeof handed === "string" && handed && handed !== model.chatId)
      void selectChat(handed, false);
    if (`graft-learned:${tabId}` in changes) filmBeat("learned");
    else if (`graft-learn:${tabId}` in changes) filmBeat("teach");
    if (`graft-learn:${tabId}` in changes || `graft-learned:${tabId}` in changes)
      void loadLearning(ux);
  });
  void watchPanel(tabId, {
    boxChat: () => model.chatId,
    busy: () => model.busy,
    follow: (chatId) => void selectChat(chatId),
  });
  const remembered = await rememberedChat(tabId, model.host, running);
  bootedAt = Date.now();
  if (remembered.chatId && !model.chatId) {
    await selectChat(remembered.chatId, false);
    borrowed = remembered.borrowed;
  }
}

/** Opened again after closing: a chat borrowed from another tab gives way to a fresh one. */
function reopened(message: OrbShown): void {
  applySummon(ux, message.summon);
  filmBeat("summon");
  void countHint();
  void loadXray(ux);
  // Teach may have started while the box was closed (Manage → Sites → Teach Graft).
  void loadLearning(ux);
  focusPrompt();
  if (!borrowed || Date.now() - bootedAt < 1500) return;
  borrowed = false;
  void selectChat(undefined);
}

/** This tab's chat, kept across reloads with the site it is on: another site starts fresh. */
function remember(chatId: string | undefined): void {
  rememberChat(tabId, chatId, model.host);
}

/** Shows another chat in this orb (the switcher), or a blank one to start (+). */
async function selectChat(chatId: string | undefined, store = true): Promise<void> {
  run = undefined;
  borrowed = false;
  sentActions = 0;
  lastVisual = "";
  lastState = "";
  model.chatId = chatId;
  model.tabChoices = null;
  model.expanded = false;
  box.transcript.setSnapshot([]);
  if (store) remember(chatId);
  render();
  if (!chatId) {
    // Through visual(), so a later reload of this tab never brings back the old chat's run.
    visual("listening", "Listening");
    focusPrompt();
  }
  try {
    await session.switchTo(chatId);
  } catch (error) {
    notice(messageOf(error));
  }
}

async function loadChats(): Promise<void> {
  model.chats = await session.listChats().catch(() => model.chats);
  render();
}

// The orb opens and stays open across daemon restarts, so one failed attempt must not leave it
// unable to send.
async function connectSession(): Promise<void> {
  const started = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      await session.connect();
      model.notice = "";
      render();
      return;
    } catch (error) {
      if (Date.now() - started > 5_000) notice(messageOf(error));
      await new Promise((resolve) =>
        globalThis.setTimeout(resolve, Math.min(500 * 2 ** Math.min(attempt, 3), 5000)),
      );
    }
  }
}

function listen(): void {
  sizeWatch.observe(root);
  box.listen();
  // A click on the cursor focuses the frame without any message; typing must still land in the field.
  addEventListener("focus", () => {
    if (document.activeElement === document.body || !document.activeElement) focusPrompt();
  });
  // Esc stops a run going on; with nothing running it tucks the box. Capture phase, first.
  addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const working = Boolean(run) && !done(run as OrbRun) && run?.status !== "needs";
      const action = escapeAction({ running: working && Boolean(session.chatId), open: true });
      if (action === "stop") void stopRun();
      else toContent({ kind: "graft.orb.hide", keepRunning: true });
    },
    { capture: true },
  );
  // Motion follows the OS setting; there is no Graft switch to hear afterwards.
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", sendPrefs);
  addEventListener("pagehide", () => void setNeeds(tabId, false));
  chrome.runtime.onMessage.addListener(
    (message: { kind?: string; tabId?: number; control?: string }, sender) => {
      if (message?.kind === "graft.orb.shown" && message.tabId === tabId)
        reopened(message as OrbShown);
      // The cursor's ■ in this tab stops this cursor's chat.
      if (message?.kind === CURSOR_STOP && sender.tab?.id === tabId) void stopRun();
      // The engine says when the user takes this tab over; the swarm rests until it's given back.
      if (message?.kind === "browserkit.control" && message.tabId === tabId) {
        userControl = message.control === "user";
        sync();
      }
    },
  );
}

/**
 * Stops this box's chat and settles the run here as Stopped even when the daemon's own settle
 * never arrives (a dropped line), so the pill never sits on "Thinking" and the next prompt sends.
 */
async function stopRun(): Promise<void> {
  try {
    await session.stop();
  } catch (error) {
    notice(messageOf(error));
  }
  globalThis.setTimeout(() => {
    if (!run || done(run)) return;
    run = { ...run, stopped: true, status: "done", label: "Stopped" };
    sync();
  }, STOP_SETTLE_MS);
}

async function answerOffer(offer: AnswerOffer): Promise<void> {
  try {
    const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url;
    const local = await localOfferAction(offer, url);
    if (local.handled) {
      notice(local.notice);
      void loadXray(ux);
      return;
    }
  } catch (error) {
    notice(messageOf(error));
    return;
  }
  if (offer.followUp.trim()) void submit(offer.followUp);
}

/** "Wrong": Graft marks the route as wrong (best effort) and is asked to try again. */
async function answerWrong(): Promise<void> {
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url;
  const input = reportWrongInput(url);
  if (input) void session.reportWrong(input).catch(() => undefined);
  await submit(WRONG_FOLLOW_UP);
}

// Sent, the box stays where it is: compose, then the working pill, then the answer in place. It
// folds to the cursor's pill only when the user dismisses it. A chat this cursor already
// has gets the message as its next turn; otherwise a new chat starts with this tab as context.
async function submit(text: string): Promise<void> {
  filmBeat("send", { text });
  model.asked = text;
  model.startedAt = Date.now();
  // The previous turn's error is stale the moment a new turn is sent.
  model.notice = "";
  delete model.durationMs;
  model.busy = true;
  // Held only while the message is handed over: a send that never answers frees the field.
  const release = globalThis.setTimeout(freeComposer, SEND_HOLD_MS);
  model.tabChoices = null;
  borrowed = false;
  model.draft = "";
  saveDraft(tabId, "");
  run = initialRun();
  sentActions = 0;
  render();
  sync();
  playSound("start");
  clearPrompt();
  try {
    if (model.chatId && session.chatId === model.chatId) await session.again(text);
    else
      await session.start(
        text,
        model.context.map((tab) => tab.tabId),
        (chatId) => {
          model.chatId = chatId;
          remember(chatId);
          render();
        },
      );
  } catch (error) {
    run = undefined;
    notice(messageOf(error));
    visual("error", "Couldn't send: " + messageOf(error));
  } finally {
    globalThis.clearTimeout(release);
    model.busy = false;
    focusPrompt();
    // The target went with this message; the next one starts without it.
    if (model.target) removeTarget(ux);
    render();
  }
}

/** A snapshot replaces the run, so the orb shows what the chat page shows; steps it already
 * played do not move the cursor again. */
function onSnapshot(entries: readonly PiEntryDto[], runState: string): void {
  box.transcript.setSnapshot(entries);
  run = initialRun();
  for (const entry of entries) onEvent({ kind: "entry-added", entry }, false);
  onEvent({ kind: "run-state", state: runState as "idle" }, false);
  sentActions = run.actions.length;
  // A replayed run ended earlier: its receipt does not take over the pill now.
  receiptPillShown = true;
  sync();
}

/** The link to the daemon dropped: connect again until it answers, then take a fresh snapshot. */
async function reconnectSession(): Promise<void> {
  if (reconnecting) return;
  reconnecting = true;
  notice("Reconnecting to Graft…");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await session.reconnect();
      break;
    } catch {
      await new Promise((resolve) =>
        globalThis.setTimeout(resolve, Math.min(500 * 2 ** Math.min(attempt, 3), 5000)),
      );
    }
  }
  reconnecting = false;
  notice("");
}

function onEvent(event: PiSessionEventDto, refresh = true): void {
  if (session.chatId) logApiWrites(event, { chatId: session.chatId, task: "" });
  const card = runCardOf(event);
  if (card) {
    if (!run) return;
    run = attachFooter(run, card);
    if (refresh) sync();
    return;
  }
  // A follow-up (from the box or the side panel) starts a new run in the same chat.
  if (!run || (event.kind === "run-state" && event.state === "running-unconfirmed" && done(run))) {
    run = initialRun();
    sentActions = 0;
  }
  const next = applyEvent(run, event, Date.now());
  if (next === run) return;
  run = next;
  clearRunNotice(event);
  if (refresh) sync();
}

/** Any run now going (a follow-up from either surface) proves the last send error is stale. */
function clearRunNotice(event: PiSessionEventDto): void {
  if (event.kind === "run-state" && /^running/.test(event.state)) clearNotice();
}

function freeComposer(): void {
  if (!model.busy) return;
  model.busy = false;
  render();
  focusPrompt();
}

/** The box's ask, line and footer follow the run. */
function syncBox(current: OrbRun): void {
  const ask = current.status === "needs" ? current.label : "";
  const line = boxLine(current);
  const same =
    ask === model.ask && sameBoxLine(model.line, line) && sameFooter(model.footer, current.footer);
  if (same) return;
  model.ask = ask;
  if (line) model.line = line;
  else delete model.line;
  if (current.footer) model.footer = current.footer;
  else delete model.footer;
  if (
    current.status === "done" &&
    model.startedAt !== undefined &&
    model.durationMs === undefined
  ) {
    model.durationMs = Date.now() - model.startedAt;
    void loadRunTabs();
  }
  if (current.status !== "done") delete model.runTabs;
  render();
  if (ask) focusPrompt();
}

/** Pushes the run to the overlay: the swarm's state, where the agent acts, what needs the user. */
/** The tabs this run opened and kept in the background, as one-click pills under the answer. */
async function loadRunTabs(): Promise<void> {
  const chatId = session.chatId;
  if (!chatId) return;
  const tabs = (await chrome.runtime
    .sendMessage({ kind: ORB_RUN_TABS, chatId })
    .catch(() => [])) as OrbViewModel["runTabs"];
  if (session.chatId !== chatId || !Array.isArray(tabs)) return;
  model.runTabs = tabs;
  render();
}

function sync(): void {
  if (!run) return;
  const state = visualState(run);
  // An answer (or an error) always frees the Reply field.
  if (done(run)) freeComposer();
  syncBox(run);
  if (state === "done" && !receiptPillShown && receiptOf(run.footer)) showReceiptOnPill();
  visual(state, pillLabel(state, run.label));
  sendNewActions(run);
  if (run.status === "needs" && !userControl)
    toContent({ kind: "graft.orb.spotlight", box: spotlightBox(run.actions, tabId) ?? null });
  changed(state);
}

/** Things that happen once per change of state: sounds and the needs count. The user's own tab
 * never joins a tab group; the engine's glow shows the agent is working in it. */
function changed(state: OrbVisualState): void {
  if (state === lastState) return;
  if (state === "needs") filmBeat("handoff");
  else if (lastState === "needs") filmBeat("resume");
  lastState = state;
  if (state !== "done") receiptPillShown = false;
  void setNeeds(tabId, state === "needs", session.chatId ?? "");
  if (state === "needs") playSound("needs");
  if (state === "done") {
    playSound("done");
    if (session.chatId) void markSeen(session.chatId, viewId);
  }
}

function sendNewActions(current: OrbRun): void {
  if (current.actions.length <= sentActions) return;
  const fresh = current.actions.slice(sentActions);
  const steps = cursorSteps(fresh, tabId);
  sentActions = current.actions.length;
  if (steps.length && !userControl) toContent({ kind: "graft.orb.cursor", steps });
}

/** For 6 s after a run ends the minimised pill says its receipt (`0.8 s · via skill`). */
function showReceiptOnPill(): void {
  const short = receiptOf(run?.footer)?.short;
  if (!short) return;
  receiptPillShown = true;
  filmBeat("receipt", { text: short });
  receiptUntil = Date.now() + RECEIPT_PILL_MS;
  globalThis.setTimeout(() => {
    receiptUntil = 0;
    sync();
  }, RECEIPT_PILL_MS);
}

function pillLabel(state: OrbVisualState, label: string): string {
  const short = receiptOf(run?.footer)?.short;
  return state === "done" && short && Date.now() < receiptUntil ? short : label;
}

function visualState(current: OrbRun): OrbVisualState {
  if (userControl) return "paused";
  return current.status === "idle" ? "thinking" : current.status;
}

function visual(state: OrbVisualState, label: string): void {
  const key = state + "|" + label;
  if (key === lastVisual) return;
  lastVisual = key;
  toContent({ kind: "graft.orb.visual", state, label });
  // Kept for the next page load in this tab: the worker hands it to the new page's cursor.
  void chrome.storage.session
    .set({ [runVisualKey(tabId)]: { state, label, at: Date.now() } })
    .catch(() => undefined);
}

/** The run this tab's previous page was showing, when it is still going. */
async function keptRun(): Promise<boolean> {
  const key = runVisualKey(tabId);
  const stored = (await chrome.storage.session.get(key).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const kept = liveRunVisual(stored[key]);
  if (kept) lastVisual = kept.state + "|" + kept.label;
  return kept !== undefined;
}

/**
 * Hand-off is manual: the chat moves to the side panel beside this page, and the box collapses.
 * The worker opens the panel (as for the cursor's ↗): sidePanel.open called from this framed
 * page does not reliably carry the click's gesture. Without the panel, the chat opens in a tab.
 */
function openPanel(chatId: string | undefined): Promise<boolean> {
  return chrome.runtime
    .sendMessage({ kind: ORB_TO_PANEL, chatId })
    .then((reply: unknown) => (reply as { ok?: unknown } | undefined)?.ok === true)
    .catch(() => false);
}

function toSidePanel(): void {
  const chatId = session.chatId;
  if (!chatId) return;
  void openPanel(chatId).then((ok) =>
    ok ? toContent({ kind: "graft.orb.hide", keepRunning: true }) : toTab(),
  );
}

/**
 * ⌘↵: the panel opens beside this page on this chat (the keypress is the user gesture
 * sidePanel.open needs), and a draft goes there as the next message. Never automatic.
 */
/**
 * A selection chip. Copy code never leaves the browser; the rest ask the chat in the selection's
 * own terms, with the picked text already attached as page context.
 */
async function instantAction(action: InstantAction): Promise<void> {
  const text = model.target?.title ?? "";
  if (!text.trim()) return;
  const prompt = instantPrompt(action, text);
  if (prompt) return submit(prompt);
  try {
    await navigator.clipboard.writeText(text.trim());
    notice("Copied code");
  } catch {
    notice("Couldn't copy the code");
  }
}

function promote(text?: string): void {
  const opened = openPanel(session.chatId);
  void opened.then((ok) => {
    if (ok) toContent({ kind: "graft.orb.hide", keepRunning: true });
    else if (!text) toTab();
  });
  if (text)
    void submit(text).then(async () => {
      const chatId = session.chatId;
      if (!chatId || !(await opened)) return;
      const windowId = (await chrome.tabs.get(tabId).catch(() => undefined))?.windowId;
      if (windowId !== undefined)
        await chrome.storage.session
          .set({ [sidePanelSelectionKey(windowId)]: chatId })
          .catch(() => undefined);
    });
}

function copyAnswer(): void {
  const text = (run?.answer ?? model.line?.text ?? "").trim();
  if (text) void navigator.clipboard.writeText(text).catch(() => undefined);
}

async function countHint(): Promise<void> {
  model.hint = await takeHint();
  render();
}

function dismissHint(): void {
  model.hint = false;
  render();
  void retireHint();
}

function toTab(): void {
  const chatId = session.chatId;
  if (!chatId) return;
  void openExtensionChat(chatId).catch(() => undefined);
  toContent({ kind: "graft.orb.hide", keepRunning: true });
}

/** Open tabs that can be pages for the message (the + list). */
async function pickTabs(): Promise<void> {
  if (model.tabChoices) {
    model.tabChoices = null;
    return render();
  }
  const tabs = await chrome.tabs.query({}).catch(() => []);
  model.tabChoices = tabs.flatMap((tab) => {
    const info = tab.id === undefined ? undefined : describeTab(tab);
    return info ? [info] : [];
  });
  render();
}

async function addContext(id: number): Promise<void> {
  const info = await tabInfo(id);
  if (info && !model.context.some((tab) => tab.tabId === id))
    model.context = [...model.context, info];
  model.tabChoices = null;
  render();
  focusPrompt();
}

function removeContext(id: number): void {
  model.context = model.context.filter((tab) => tab.tabId !== id);
  render();
  focusPrompt();
}

function view(): ReactNode {
  return createElement(OrbBox, {
    model: { ...model, rows: box.transcript.rows },
    actions: {
      submit: (text) => void submit(text),
      // The box keeps the unsent text in its own model too: the composer unmounts whenever the
      // box shows another face (a run, a hand-off), and a remount must put the draft back.
      draft: (text) => {
        model.draft = text;
        saveDraft(tabId, text);
      },
      minimize: () => toContent({ kind: "graft.orb.hide", keepRunning: true }),
      selectChat: (chatId) => void selectChat(chatId),
      newChat: () => void selectChat(undefined),
      loadChats: () => void loadChats(),
      toSidePanel,
      answerOffer: (offer) => void answerOffer(offer),
      answerWrong: () => void answerWrong(),
      expand: () => box.expand(),
      collapse: () => box.collapse(),
      stop: () => void stopRun(),
      handoffDone: (answer) => box.handoffDone(answer),
      handoffSkip: () => box.handoffSkip(),
      promote,
      copyAnswer,
      dismissHint,
      toggleLearning: () => void toggleLearning(ux),
      openManage: (route) => void openManage(route).catch(() => undefined),
      removeTarget: () => {
        removeTarget(ux);
        focusPrompt();
      },
      instant: (action) => void instantAction(action),
      hoverTarget: (on) =>
        toContent({ kind: "graft.orb.target", action: on ? "hover" : "unhover" }),
      pickTabs: () => void pickTabs(),
      addContext: (id) => void addContext(id),
      removeContext,
      jumpToTab: (tabId) =>
        void chrome.runtime.sendMessage({ kind: ORB_JUMP_TAB, tabId }).catch(() => undefined),
      selectModel: (chosen) => selectOrbModel(session, model, render, chosen),
      selectThinking: (level) => selectOrbThinking(session, model, render, level),
      openModels: () => void openManage("#models").catch(() => undefined),
    },
  });
}

let lastLayout = "";
function render(): void {
  if (update) update(view());
  else update = mountGraftUi(root, view());
  // A width change alone may not change the root's height, so say the new layout at once.
  const layout = boxLayout(model) + islandState(model);
  if (layout !== lastLayout) {
    lastLayout = layout;
    requestAnimationFrame(reportSize);
  }
}

function sendPrefs(): void {
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.documentElement.toggleAttribute("data-reduced-motion", reduceMotion);
  toContent({ kind: "graft.orb.prefs", reduceMotion });
}

/** The root, and the box inside it: the working line changes width without changing the root. */
const sizeWatch = new ResizeObserver(() => reportSize());

function reportSize(): void {
  const island = root.querySelector<HTMLElement>(".island");
  if (island) sizeWatch.observe(island);
  toContent(measureBox(root, model));
}

function toContent(message: OrbToContent): void {
  void chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined);
}

function clearPrompt(): void {
  const prompt = document.getElementById("prompt") as HTMLTextAreaElement | null;
  if (!prompt) return;
  prompt.value = "";
  prompt.dispatchEvent(new Event("input", { bubbles: true }));
}

function focusPrompt(): void {
  requestAnimationFrame(() =>
    (document.getElementById("prompt") as HTMLTextAreaElement | null)?.focus(),
  );
}

function notice(text: string): void {
  model.notice = text;
  render();
}

/** A send that is now running clears the last error line: it no longer describes this turn. */
function clearNotice(): void {
  if (!model.notice) return;
  notice("");
}

async function tabInfo(id: number): Promise<OrbTab | undefined> {
  const tab = await chrome.tabs.get(id).catch(() => undefined);
  return tab ? describeTab(tab) : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}
