import {
  closeWhenQuiet,
  createOpenReceipt,
  noteDialogClose,
  noteDialogOpen,
  noteDownload,
  noteDownloadReissue,
  noteDownloadReissueDone,
  noteNavigationDone,
  noteNavigationStart,
  rebaseReceipt,
  noteRequestEnd,
  noteRequestStart,
  noteRequestStreaming,
  chooseReceipt,
  overlapText,
  settledRequests,
  type OpenReceipt,
  type TrackedRequest,
} from "./evidence/receipt.js";
import { onEngineInstall } from "./native-engine-install.js";
import { isStreamingResponse } from "./streaming-response.js";
import {
  ActionNetworkCollector,
  MAX_PAGE_ERRORS,
  type ActionNetworkSummary,
} from "./observe/action-network.js";

// One receipt per action: the dialog, download, navigation and document/fetch/XHR calls that
// action could have caused. A click with nothing in flight still closes at once.
export interface ActionReceipt {
  popups: { tabId: number; url: string }[];
  dialog?: { type: string; message: string; accepted: boolean };
  navigated: boolean;
  download?: { url: string; filename: string; token?: string };
  requests?: ReceiptRequest[];
  /** An earlier input on this tab timed out and may still land. */
  lateReply?: string;
  /** Still running when the cap closed the receipt, e.g. "request:/api/export". */
  open?: string[];
  /** A request was attributed here while another action on the tab was still open. */
  overlap?: string;
  /** Uncaught page errors emitted during the action (max 3). */
  pageErrors?: string[];
  /** Bounded action-scoped network settle summary. */
  network?: ActionNetworkSummary;
}
export interface ReceiptRequest {
  method: string;
  url: string;
  status?: number;
  error?: string;
}

const MAX_REQUESTS = 8;

let beforeQuiet: ((actionId: string) => Promise<void>) | undefined;
const reissuedNames = new Map<string, string>();

/** Runs after the action, before the receipt waits out its quiet period. */
export function onBeforeReceiptQuiet(fn: (actionId: string) => Promise<void>): void {
  beforeQuiet = fn;
}

export interface ReceiptReissueState {
  tabId: number;
  startedAt: number;
  hasDownload: boolean;
}

/** What a dropped download needs in order to decide whether to send it again. */
export function receiptReissueState(actionId: string): ReceiptReissueState | undefined {
  const live = lives.get(actionId);
  if (!live) return undefined;
  return {
    tabId: live.open.tabId,
    startedAt: live.open.startedAt,
    hasDownload: Boolean(live.body.download),
  };
}

/** Keeps the receipt open until a reissued download arrives, or the reissue is given up. */
export function holdDownloadReissue(actionId: string): void {
  const live = lives.get(actionId);
  if (!live) return;
  noteDownloadReissue(live.open, Date.now());
}

export function releaseDownloadReissue(actionId: string): void {
  const live = lives.get(actionId);
  if (!live) return;
  noteDownloadReissueDone(live.open, Date.now());
}

/** The name to use when the download item does not have one yet. */
export function rememberReissuedName(url: string, name: string): void {
  if (!url || !name) return;
  reissuedNames.set(url, name.slice(0, 300));
  if (reissuedNames.size > 32) reissuedNames.delete(reissuedNames.keys().next().value ?? "");
}

interface LiveReceipt {
  open: OpenReceipt;
  body: ActionReceipt;
  collector: ActionNetworkCollector;
}

const lives = new Map<string, LiveReceipt>();
const byTab = new Map<number, string[]>();
const tabUrls = new Map<string, Promise<string | undefined>>();
const lookups = new Set<Promise<void>>();
const lateNotes = new Map<number, { detail: string; landed: boolean }>();
let actionSeq = 0;

/** An input-class send timed out. The next receipt on this tab says so. */
export function noteLateInput(tabId: number, detail: string): void {
  lateNotes.set(tabId, { detail: detail.slice(0, 180), landed: false });
}

/** The timed-out input's CDP call settled after the limit. */
export function noteLateInputLanded(tabId: number): void {
  const note = lateNotes.get(tabId);
  if (note) note.landed = true;
}

export function beginReceipt(tabId: number): string {
  const actionId = `a${++actionSeq}`;
  const lateReply = takeLateNote(tabId);
  const body: ActionReceipt = {
    popups: [],
    navigated: false,
    ...(lateReply ? { lateReply } : {}),
  };
  const startedAt = Date.now();
  lives.set(actionId, {
    open: createOpenReceipt(actionId, tabId, startedAt),
    body,
    collector: new ActionNetworkCollector(startedAt),
  });
  const open = byTab.get(tabId) ?? [];
  open.push(actionId);
  byTab.set(tabId, open);
  tabUrls.set(
    actionId,
    chrome.tabs.get(tabId).then(
      (tab) => tab.url,
      () => undefined,
    ),
  );
  return actionId;
}

/** Rebases the action's causal window on the moment its input is dispatched (see rebaseReceipt). */
export function noteActionStart(actionId: string, now = Date.now()): void {
  const live = lives.get(actionId);
  if (live) rebaseReceipt(live.open, now);
}

/** Waits until this action's caused work is quiet, then returns the receipt. */
export async function finishReceipt(actionId: string): Promise<ActionReceipt> {
  const live = lives.get(actionId);
  if (!live) return { popups: [], navigated: false };
  if (beforeQuiet) await beforeQuiet(actionId).catch(() => releaseDownloadReissue(actionId));
  const closed = await closeWhenQuiet(live.open);
  await drainLookups();
  copyRequests(live);
  if (closed.open?.length) live.body.open = closed.open;
  const note = overlapText(opensOn(live.open.tabId), live.open);
  if (note) live.body.overlap = note;
  return detach(actionId) ?? live.body;
}

/** Drops an action's receipt when the action failed before it could close. */
export function dropReceipt(actionId: string): void {
  detach(actionId);
}

/** The latest receipt for a tab, without waiting. Tests and early readers use this. */
export function takeReceipt(tabId: number): ActionReceipt {
  const actionId = byTab.get(tabId)?.at(-1);
  if (!actionId) return { popups: [], navigated: false };
  const live = lives.get(actionId);
  if (live) copyRequests(live);
  return detach(actionId) ?? { popups: [], navigated: false };
}

/** The dialog policy records what it answered while this action's receipt is open. */
export function noteReceiptDialog(
  tabId: number,
  dialog: { type: string; message: string; accepted: boolean },
): void {
  const live = liveFor(tabId);
  if (!live) return;
  live.body.dialog = {
    type: dialog.type.slice(0, 40),
    message: dialog.message.slice(0, 300),
    accepted: dialog.accepted,
  };
  noteDialogOpen(live.open, Date.now());
}

export function noteReceiptPopup(openerId: number, tabId: number, url = ""): void {
  const live = liveFor(openerId);
  if (!live) return;
  live.body.popups.push({ tabId, url });
}

function liveFor(tabId: number, share = false): LiveReceipt | undefined {
  const chosen = chooseReceipt(opensOn(tabId), tabId, share);
  return chosen ? lives.get(chosen.actionId) : undefined;
}

function opensOn(tabId: number): OpenReceipt[] {
  return (byTab.get(tabId) ?? []).flatMap((id) => {
    const live = lives.get(id);
    return live ? [live.open] : [];
  });
}

function copyRequests(live: LiveReceipt): void {
  const requests = keptRequests(settledRequests(live.open));
  if (requests.length) live.body.requests = requests;
  else delete live.body.requests;
  const network = live.collector.summary(Date.now());
  if (network.pageErrors.length)
    live.body.pageErrors = network.pageErrors.slice(0, MAX_PAGE_ERRORS);
  else delete live.body.pageErrors;
  live.body.network = network;
}

function detach(actionId: string): ActionReceipt | undefined {
  const live = lives.get(actionId);
  if (!live) return undefined;
  lives.delete(actionId);
  tabUrls.delete(actionId);
  const rest = (byTab.get(live.open.tabId) ?? []).filter((id) => id !== actionId);
  if (rest.length) byTab.set(live.open.tabId, rest);
  else byTab.delete(live.open.tabId);
  return live.body;
}

function takeLateNote(tabId: number): string | undefined {
  const note = lateNotes.get(tabId);
  if (!note) return undefined;
  lateNotes.delete(tabId);
  const text = note.landed ? `late reply landed: ${note.detail}` : `late reply: ${note.detail}`;
  return text.slice(0, 300);
}

function keptRequests(requests: TrackedRequest[]): ReceiptRequest[] {
  const failed = requests.filter((item) => item.error || (item.status ?? 0) >= 400);
  const rest = requests.filter((item) => !failed.includes(item));
  return [...failed, ...rest].slice(0, MAX_REQUESTS);
}

/**
 * A CDP event can sit in a busy worker's message queue for longer than the 500ms causal window.
 * `Date.now()` on delivery then makes a request the action really caused look out of window and the
 * receipt drops it ("missing POST" under load). Chrome stamps every Network event with `wallTime`
 * (seconds since the epoch, in the browser); using that keeps attribution tied to when the request
 * actually happened, no matter how late the event was delivered. Fall back to the local clock for
 * events that have no stamp.
 */
function eventTime(params: Record<string, unknown>): number {
  const wall = Number((params as { wallTime?: number }).wallTime);
  return Number.isFinite(wall) && wall > 0 ? Math.round(wall * 1000) : Date.now();
}

function onRequest(live: LiveReceipt, params: Record<string, unknown>): void {
  if (params.type !== "XHR" && params.type !== "Fetch" && params.type !== "Document") return;
  const request = (params.request ?? {}) as { method?: string; url?: string };
  noteRequestStart(live.open, {
    id: String(params.requestId ?? ""),
    method: String(request.method ?? "GET"),
    url: String(request.url ?? ""),
    at: eventTime(params),
  });
}

function onResponse(live: LiveReceipt, params: Record<string, unknown>): void {
  const response = params.response as { status?: number } | undefined;
  const status = Number(response?.status ?? 0);
  if (isStreamingResponse(response))
    return noteRequestStreaming(live.open, {
      id: String(params.requestId ?? ""),
      at: eventTime(params),
    });
  noteRequestEnd(live.open, { id: String(params.requestId ?? ""), at: eventTime(params), status });
}

function onFailed(live: LiveReceipt, params: Record<string, unknown>): void {
  noteRequestEnd(live.open, {
    id: String(params.requestId ?? ""),
    at: eventTime(params),
    error: String(params.errorText ?? "failed"),
  });
}

function onDialogClosed(live: LiveReceipt, params: Record<string, unknown>): void {
  if (live.body.dialog) live.body.dialog.accepted = Boolean(params.result);
  noteDialogClose(live.open, Date.now());
}

function onDownload(live: LiveReceipt, params: Record<string, unknown>): void {
  if (live.body.download) return;
  const url = String(params.url ?? "").slice(0, 2000);
  live.body.download = {
    url,
    filename: downloadName(url, String(params.suggestedFilename ?? "")),
    ...(params.guid ? { token: String(params.guid).slice(0, 200) } : {}),
  };
  noteDownload(live.open, Date.now());
  releaseDownloadReissue(live.open.actionId);
}

function onFrame(live: LiveReceipt, params: Record<string, unknown>): void {
  const frame = params.frame as { parentId?: string; url?: string } | undefined;
  if (frame?.parentId) return;
  noteNavigationStart(live.open, Date.now());
  const next = String(frame?.url ?? "");
  const check = confirmNavigation(live, next).finally(() => lookups.delete(check));
  lookups.add(check);
}

/** A same-document frame event is not a navigation, so it must not hold the receipt for 15s. */
async function confirmNavigation(live: LiveReceipt, next: string): Promise<void> {
  const current = await tabUrls.get(live.open.actionId);
  if (!lives.has(live.open.actionId)) return;
  if (current && next && sameDocument(current, next)) {
    noteNavigationDone(live.open, Date.now());
    return;
  }
  live.body.navigated = true;
}

function noteCreatedDownload(item: chrome.downloads.DownloadItem): void {
  const lookup = matchDownload(item).finally(() => lookups.delete(lookup));
  lookups.add(lookup);
}

async function matchDownload(item: chrome.downloads.DownloadItem): Promise<void> {
  for (const [actionId, live] of [...lives].reverse()) {
    if (live.body.download) continue;
    const tabUrl = await tabUrls.get(actionId);
    if (!tabUrl || !downloadFromTab(tabUrl, item)) continue;
    const downloadUrl = item.url.slice(0, 2000);
    live.body.download = {
      url: downloadUrl,
      filename: downloadName(downloadUrl, item.filename.split(/[\\/]/).pop() || "", item.finalUrl),
    };
    noteDownload(live.open, Date.now());
    releaseDownloadReissue(actionId);
    return;
  }
}

function downloadName(url: string, suggested: string, finalUrl = ""): string {
  if (suggested) return suggested.slice(0, 300);
  return (reissuedNames.get(url) || (finalUrl ? reissuedNames.get(finalUrl) : "") || "").slice(
    0,
    300,
  );
}

async function drainLookups(): Promise<void> {
  if (lookups.size) await Promise.all([...lookups]);
  if (lookups.size) await Promise.all([...lookups]);
}

function downloadFromTab(tabUrl: string, item: chrome.downloads.DownloadItem): boolean {
  return [item.referrer, item.url, item.finalUrl].some(
    (candidate) => !!candidate && sameOrigin(tabUrl, candidate),
  );
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function sameDocument(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return (
      left.origin === right.origin &&
      left.pathname === right.pathname &&
      left.search === right.search
    );
  } catch {
    return false;
  }
}

onEngineInstall(() => {
  chrome.downloads?.onCreated.addListener(noteCreatedDownload);
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId === undefined) return;
    const live = liveFor(source.tabId, method === "Network.requestWillBeSent");
    if (!live) return;
    const data = (params ?? {}) as Record<string, unknown>;
    if (method.startsWith("Network.")) {
      live.collector.handle({ method, params: data }, eventTime(data));
      applyNetwork(live, method, data);
    } else if (method === "Runtime.exceptionThrown") {
      live.collector.handle({ method, params: data }, Date.now());
    } else if (method === "Page.javascriptDialogClosed") onDialogClosed(live, data);
    else if (method === "Page.downloadWillBegin") onDownload(live, data);
    else if (method === "Page.frameNavigated") onFrame(live, data);
    else if (method === "Page.loadEventFired" || method === "Page.navigatedWithinDocument")
      noteNavigationDone(live.open, Date.now());
  });
});

function applyNetwork(live: LiveReceipt, method: string, params: Record<string, unknown>): void {
  if (method === "Network.requestWillBeSent") onRequest(live, params);
  else if (method === "Network.responseReceived") onResponse(live, params);
  else if (method === "Network.loadingFailed") onFailed(live, params);
  else if (method === "Network.loadingFinished")
    noteRequestEnd(live.open, { id: String(params.requestId ?? ""), at: eventTime(params) });
}
