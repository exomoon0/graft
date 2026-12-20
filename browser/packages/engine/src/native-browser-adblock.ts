// Local ads-and-tracking blocking for Graft-driven tabs. Rules come from the cached filter list
// (loaded on first enabled use) and run as Chrome declarativeNetRequest session rules scoped to one
// tab, so the user's own tabs are untouched. Cosmetic rules are injected as a small hidden style
// script through the debugger; network matches are counted for session/site telemetry.

import {
  adBlockDnrRules,
  adBlockEnvValue,
  adBlockOptedOutByEnv,
  cosmeticScriptSource,
  shouldBlockRequest,
  type AdBlockFilterSet,
  type DnrRuleSpec,
} from "./adblock-filter.js";
import { loadAdBlockFilter } from "./adblock-store.js";
import { send } from "./cdp/send.js";
import { AD_BLOCK_KEY, engineConfig } from "./engine-config.js";
import { onEngineInstall } from "./native-engine-install.js";
import {
  browserDebuggerAttached,
  browserSessionOwner,
  onBrowserDebuggerAttached,
  wantNetwork,
} from "./native-browser-session.js";
import { recordBlockedRequest, siteBlockedSnapshot } from "./site-health.js";

type Params = Record<string, unknown>;
type Rule = chrome.declarativeNetRequest.Rule;

const RULE_BASE = 810_000;
const RULE_SPAN = 90_000;
const MAX_TRACKED_REQUESTS = 1_000;
const CDP_TYPE_TO_FILTER: Record<string, string> = {
  Document: "document",
  Stylesheet: "stylesheet",
  Image: "image",
  Media: "media",
  Font: "font",
  Script: "script",
  XHR: "xmlhttprequest",
  Fetch: "xmlhttprequest",
  WebSocket: "websocket",
  Ping: "ping",
  Other: "other",
};

interface ActiveTab {
  ruleIds: number[];
  filter: AdBlockFilterSet;
  chatId?: string;
  override?: boolean;
  cosmeticIds: string[];
  cosmeticInstalled: boolean;
}
interface CellRun {
  chatId: string;
  override?: boolean;
  enabled: boolean;
  baseline: number;
}
interface RequestMeta {
  url: string;
  documentURL?: string;
  type?: string;
  redirectCounted?: boolean;
}

const active = new Map<number, ActiveTab>();
const chatRuns = new Map<string, Map<string, boolean | undefined>>();
const cellRuns = new Map<string, CellRun>();
const requests = new Map<number, Map<string, RequestMeta>>();
const sessionBlocked = new Map<string, number>();
const taken = new Set<number>();
let nextRule = 0;
let totalBlocked = 0;
let swept: Promise<void> | undefined;

export interface AdBlockCellSummary {
  enabled: boolean;
  blocked: number;
}

export interface AdBlockTelemetry {
  blocked: number;
  sessions: { session: string; blocked: number }[];
  sites: { site: string; blockedCount: number }[];
}

function freeRuleId(): number {
  for (let tries = 0; tries < RULE_SPAN; tries++) {
    const id = RULE_BASE + (nextRule++ % RULE_SPAN);
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
  throw new Error("No free ad-block rule id.");
}

function inRange(id: number): boolean {
  return id >= RULE_BASE && id < RULE_BASE + RULE_SPAN;
}

/** Clear ids a previous service-worker life left behind in our range before first use. */
function sweepStale(): Promise<void> {
  swept ??= (async () => {
    const list = await chrome.declarativeNetRequest.getSessionRules().catch(() => [] as Rule[]);
    const stale = list.map((item) => item.id).filter(inRange);
    if (stale.length)
      await chrome.declarativeNetRequest
        .updateSessionRules({ removeRuleIds: stale })
        .catch(() => undefined);
  })();
  return swept;
}

function chatOverrideFor(chatId: string | undefined): boolean | undefined {
  if (!chatId) return undefined;
  const runs = chatRuns.get(chatId);
  if (!runs?.size) return undefined;
  let sawTrue = false;
  for (const override of runs.values()) {
    if (override === false) return false;
    if (override === true) sawTrue = true;
  }
  return sawTrue ? true : undefined;
}

/** Whether a run's effective ad-block state is on: env opt-out, explicit override, then setting. */
export async function resolveAdBlockEnabled(override?: boolean): Promise<boolean> {
  if (adBlockOptedOutByEnv(adBlockEnvValue())) return false;
  if (override !== undefined) return override;
  return engineConfig.adBlock ? engineConfig.adBlock().catch(() => true) : true;
}

async function addRulesForTab(
  tabId: number,
): Promise<{ ruleIds: number[]; filter: AdBlockFilterSet }> {
  await sweepStale();
  const filter = await loadAdBlockFilter();
  const specs: DnrRuleSpec[] = adBlockDnrRules(filter, [tabId]);
  if (!specs.length) return { ruleIds: [], filter };
  const addRules = specs.map((spec) => ({ ...spec, id: freeRuleId() })) as Rule[];
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules });
  } catch (error) {
    for (const rule of addRules) taken.delete(rule.id);
    throw error;
  }
  return { ruleIds: addRules.map((rule) => rule.id), filter };
}

async function removeCosmetic(tabId: number, entry: ActiveTab): Promise<void> {
  if (!browserDebuggerAttached(tabId)) return;
  for (const identifier of entry.cosmeticIds) {
    await send(
      { tabId },
      "Page.removeScriptToEvaluateOnNewDocument",
      { identifier },
      { label: "adblock" },
    ).catch(() => undefined);
  }
  await send(
    { tabId },
    "Runtime.evaluate",
    { expression: 'document.getElementById("graft-adblock-cosmetic")?.remove()' },
    { label: "adblock" },
  ).catch(() => undefined);
}

async function removeRulesForTab(tabId: number): Promise<void> {
  const entry = active.get(tabId);
  active.delete(tabId);
  requests.delete(tabId);
  if (!entry) return;
  await removeCosmetic(tabId, entry);
  if (!entry.ruleIds.length) return;
  for (const id of entry.ruleIds) taken.delete(id);
  await chrome.declarativeNetRequest
    .updateSessionRules({ removeRuleIds: entry.ruleIds })
    .catch(() => undefined);
}

async function installCosmeticForTab(tabId: number): Promise<void> {
  const entry = active.get(tabId);
  if (!entry || entry.cosmeticInstalled || !browserDebuggerAttached(tabId)) return;
  entry.cosmeticInstalled = true;
  const source = cosmeticScriptSource(entry.filter);
  try {
    const reply = (await send(
      { tabId },
      "Page.addScriptToEvaluateOnNewDocument",
      { source },
      { label: "adblock" },
    )) as { identifier?: string } | undefined;
    if (reply?.identifier) entry.cosmeticIds.push(reply.identifier);
    await send({ tabId }, "Runtime.evaluate", { expression: source }, { label: "adblock" }).catch(
      () => undefined,
    );
  } catch {
    entry.cosmeticInstalled = false;
  }
}

/**
 * Synchronizes one tab's ad-block rules with the current override/setting. Returns whether
 * blocking is active on the tab. `override` (CLI/SDK per-run) wins over the stored setting.
 */
export async function syncAdBlockTab(
  tabId: number,
  options: { chatId?: string; override?: boolean | undefined } = {},
): Promise<boolean> {
  const existing = active.get(tabId);
  const chatId = options.chatId ?? existing?.chatId ?? browserSessionOwner(tabId);
  const hasOverride = Object.prototype.hasOwnProperty.call(options, "override");
  const override = hasOverride ? options.override : chatOverrideFor(chatId);
  const enabled = await resolveAdBlockEnabled(override);
  if (!enabled) {
    await removeRulesForTab(tabId);
    return false;
  }
  if (existing && existing.chatId === chatId && existing.override === override) {
    wantNetwork(tabId);
    void installCosmeticForTab(tabId);
    return true;
  }
  if (!existing) {
    try {
      const { ruleIds, filter } = await addRulesForTab(tabId);
      if (!filter.network.length && !filter.cosmetic.length) return false;
      active.set(tabId, {
        ruleIds,
        filter,
        cosmeticIds: [],
        cosmeticInstalled: false,
        ...(chatId ? { chatId } : {}),
        ...(override !== undefined ? { override } : {}),
      });
    } catch {
      return false;
    }
  } else {
    active.set(tabId, {
      ...existing,
      ...(chatId ? { chatId } : {}),
      ...(override !== undefined ? { override } : {}),
    });
  }
  wantNetwork(tabId);
  void installCosmeticForTab(tabId);
  return true;
}

/** Releases ad-block rules for tabs when a cell stops driving them (and on tab close). */
export async function releaseAdBlockTabs(tabIds: Iterable<number>): Promise<void> {
  for (const tabId of tabIds) await removeRulesForTab(tabId);
}

/** Ends a cell run: starts releasing its tab rules and returns the cell result field. */
export function finishAdBlockCell(
  cellId: string,
  tabIds: Iterable<number>,
): { adBlock: AdBlockCellSummary } {
  void releaseAdBlockTabs(tabIds);
  return { adBlock: completeAdBlockRun(cellId) };
}

/** Guards one cell tab with the local ad/tracker rules for its effective per-run override. */
export async function guardCellAdBlock(
  tabId: number,
  chatId: string,
  override?: boolean | undefined,
): Promise<void> {
  await syncAdBlockTab(tabId, { chatId, override }).catch(() => false);
}

/** Re-applies the current override/setting to every tab that currently has ad-block state. */
export async function resyncActiveAdBlockTabs(): Promise<void> {
  for (const [tabId, entry] of [...active.entries()])
    await syncAdBlockTab(tabId, {
      ...(entry.chatId ? { chatId: entry.chatId } : {}),
      ...(entry.override !== undefined ? { override: entry.override } : {}),
    });
}

/** Records a cell run's per-run opt-out/opt-in and baseline for its session telemetry. */
export async function noteAdBlockRun(
  chatId: string,
  cellId: string,
  override?: boolean,
): Promise<void> {
  const enabled = await resolveAdBlockEnabled(override ?? chatOverrideFor(chatId));
  let runs = chatRuns.get(chatId);
  if (!runs) chatRuns.set(chatId, (runs = new Map()));
  runs.set(cellId, override);
  cellRuns.set(cellId, {
    chatId,
    ...(override !== undefined ? { override } : {}),
    enabled,
    baseline: sessionBlocked.get(chatId) ?? 0,
  });
}

/** Ends a cell run's accounting and returns its telemetry summary. */
export function completeAdBlockRun(cellId: string): AdBlockCellSummary {
  const entry = cellRuns.get(cellId);
  if (!entry) return { enabled: false, blocked: 0 };
  cellRuns.delete(cellId);
  const runs = chatRuns.get(entry.chatId);
  runs?.delete(cellId);
  if (runs && runs.size === 0) chatRuns.delete(entry.chatId);
  const total = sessionBlocked.get(entry.chatId) ?? 0;
  return { enabled: entry.enabled, blocked: Math.max(0, total - entry.baseline) };
}

function recordHit(tabId: number, pageUrl: string): void {
  const entry = active.get(tabId);
  if (!entry) return;
  totalBlocked += 1;
  recordBlockedRequest({ url: pageUrl });
  const chatId = entry.chatId ?? browserSessionOwner(tabId);
  if (!chatId) return;
  sessionBlocked.set(chatId, (sessionBlocked.get(chatId) ?? 0) + 1);
}

function filterTypeOf(cdpType: string | undefined): string | undefined {
  return cdpType ? CDP_TYPE_TO_FILTER[cdpType] : undefined;
}

/** Handles one CDP network event for counting requests blocked or replaced by filter rules. */
export function handleAdBlockNetworkEvent(tabId: number, method: string, raw: unknown): void {
  const entry = active.get(tabId);
  if (!entry) return;
  const params = (raw ?? {}) as Params;
  const requestId = String(params.requestId ?? "");
  if (!requestId) return;
  if (method === "Network.requestWillBeSent") {
    const request = (params.request ?? {}) as Params;
    const url = typeof request.url === "string" ? request.url : "";
    if (!url) return;
    const documentURL =
      typeof params.documentURL === "string" && params.documentURL ? params.documentURL : undefined;
    const type = typeof params.type === "string" ? params.type : undefined;
    let map = requests.get(tabId);
    if (!map) requests.set(tabId, (map = new Map()));
    let redirectCounted = false;
    const decision = shouldBlockRequest(url, documentURL, entry.filter, filterTypeOf(type));
    if (decision.blocked && decision.redirect) {
      redirectCounted = true;
      recordHit(tabId, documentURL || url);
    }
    map.set(requestId, {
      url,
      ...(documentURL ? { documentURL } : {}),
      ...(type ? { type } : {}),
      ...(redirectCounted ? { redirectCounted: true } : {}),
    });
    if (map.size > MAX_TRACKED_REQUESTS) {
      const oldest = map.keys().next().value as string | undefined;
      if (oldest !== undefined) map.delete(oldest);
    }
    return;
  }
  if (method === "Network.loadingFinished") {
    requests.get(tabId)?.delete(requestId);
    return;
  }
  if (method !== "Network.loadingFailed") return;
  const map = requests.get(tabId);
  const meta = map?.get(requestId);
  map?.delete(requestId);
  if (!meta || meta.redirectCounted) return;
  const blocked =
    Boolean(params.blockedReason) ||
    /ERR_BLOCKED_BY_CLIENT|blocked by client/i.test(String(params.errorText ?? ""));
  if (!blocked || params.canceled === true || meta.type === "Document") return;
  const decision = shouldBlockRequest(
    meta.url,
    meta.documentURL,
    entry.filter,
    filterTypeOf(meta.type),
  );
  if (!decision.blocked || decision.redirect) return;
  recordHit(tabId, meta.documentURL || meta.url);
}

/** Raw blocked counters for engine health: global total, per session and per site. */
export function adBlockTelemetrySnapshot(): AdBlockTelemetry {
  return {
    blocked: totalBlocked,
    sessions: [...sessionBlocked.entries()]
      .map(([session, blocked]) => ({ session, blocked }))
      .sort((left, right) => left.session.localeCompare(right.session)),
    sites: siteBlockedSnapshot(),
  };
}

/** Tests only: forget all ad-block state and counters. */
export async function resetAdBlockForTest(): Promise<void> {
  for (const tabId of [...active.keys()]) await removeRulesForTab(tabId);
  active.clear();
  chatRuns.clear();
  cellRuns.clear();
  requests.clear();
  sessionBlocked.clear();
  taken.clear();
  nextRule = 0;
  totalBlocked = 0;
  swept = undefined;
}

onBrowserDebuggerAttached(async (tabId) => {
  const entry = active.get(tabId);
  if (!entry) return;
  entry.cosmeticIds = [];
  entry.cosmeticInstalled = false;
  await installCosmeticForTab(tabId);
});

onEngineInstall(() => {
  chrome.debugger.onEvent.addListener((source, method, raw) => {
    if (source.tabId === undefined) return;
    handleAdBlockNetworkEvent(source.tabId, method, raw);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    requests.delete(tabId);
    if (!active.has(tabId)) return;
    void removeRulesForTab(tabId);
  });
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== "local" || changes[AD_BLOCK_KEY] === undefined) return;
    void resyncActiveAdBlockTabs();
  });
});
