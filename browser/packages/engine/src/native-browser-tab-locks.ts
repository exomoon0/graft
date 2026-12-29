// Hard locks a tab gets when it is opened (openTab {readOnly, allowedOrigins}). A read-only tab
// is read and navigated, never clicked, typed in, pasted into or uploaded to: every such step
// fails with TAB_READ_ONLY. A tab with allowed origins only loads pages on those origins: a
// navigate step elsewhere fails with TAB_ORIGIN_BLOCKED, and session network rules block the
// tab's own top-level loads (links, redirects, scripts that set location) to any other origin.
// The locks last as long as the tab and survive the service worker sleeping.
import { type BrowserStep, type OutcomeCode, type RefusalDetail } from "@browserkit/protocol";
import { engineConfig } from "./engine-config.js";
import { onEngineInstall } from "./native-engine-install.js";

/** Typed refusal error raised by tab or permission locks with a closed OutcomeCode + next_call. */
export class TabLockError extends Error {
  readonly code: OutcomeCode;
  readonly detail: RefusalDetail;

  constructor(code: OutcomeCode, message: string, detail: RefusalDetail = {}) {
    super(message);
    this.name = "TabLockError";
    this.code = code;
    this.detail = detail;
  }
}

export interface TabLocks {
  readOnly?: boolean;
  allowedOrigins?: string[];
  /** Absolute epoch ms after which the lock fails closed. */
  expiresAt?: number;
  /** Sliding idle window in ms after which the lock fails closed. */
  idleTimeoutMs?: number;
  /** Last epoch ms an allowed step ran against this locked tab. */
  lastActiveAt?: number;
  /** Allows internal read-only snapshot ops even when arbitrary Runtime.evaluate is blocked. */
  allowInternalReadOnlySnapshot?: boolean;
}

const STORAGE_KEY = "browserkit-tab-locks";
const RULE_BASE = 799_000;
const RULE_SPAN = 1_000;
const locks = new Map<number, TabLocks & { ruleIds: number[] }>();
let sequence = 0;
let restored: Promise<void> | undefined;

const READ_ONLY_OPS = new Set([
  "click",
  "hold",
  "fill",
  "paste",
  "press",
  "pointer",
  "keys",
  "upload",
]);
const WRITE_CDP =
  /^(Input\.|DOM\.(set|remove|focus)|Page\.(handleJavaScriptDialog|setInterceptFileChooser))/;

/** Origins as "scheme://host[:port]"; anything that is not an http(s) URL is dropped. */
export function normalOrigins(origins: readonly string[]): string[] {
  const out = new Set<string>();
  for (const origin of origins) {
    const url = URL.canParse(origin) ? new URL(origin) : undefined;
    if (url && (url.protocol === "http:" || url.protocol === "https:")) out.add(url.origin);
  }
  return [...out];
}

export function originAllowed(url: string, origins: readonly string[] | undefined): boolean {
  if (!origins?.length) return true;
  if (url === "about:blank") return true;
  return URL.canParse(url) && origins.includes(new URL(url).origin);
}

const INTERNAL_SNAPSHOT_OPS = new Set(["snapshot", "observe", "text", "aria", "listTabs"]);

/** True when a step is an internal read-only snapshot read (never arbitrary JS or writes). */
export function isInternalReadOnlySnapshotStep(step: BrowserStep): boolean {
  if (!INTERNAL_SNAPSHOT_OPS.has(step.op)) return false;
  return !writesPage(step);
}

/** True when a tab lock's absolute expiry or idle timeout has elapsed. */
export function isLockExpired(tabLocks: TabLocks | undefined, now = Date.now()): boolean {
  if (!tabLocks) return false;
  if (typeof tabLocks.expiresAt === "number" && now >= tabLocks.expiresAt) return true;
  if (
    typeof tabLocks.idleTimeoutMs === "number" &&
    tabLocks.idleTimeoutMs > 0 &&
    typeof tabLocks.lastActiveAt === "number" &&
    now - tabLocks.lastActiveAt >= tabLocks.idleTimeoutMs
  ) {
    return true;
  }
  return false;
}

/** Why a step may not run on a tab with these locks, or undefined when it may. */
export function lockedStep(
  step: BrowserStep,
  tabLocks: TabLocks | undefined,
  now = Date.now(),
): string | undefined {
  if (!tabLocks) return undefined;
  if (isLockExpired(tabLocks, now)) {
    return `TAB_LOCK_EXPIRED: tab lock expired; re-open or re-grant scope before running ${step.op}`;
  }
  if (tabLocks.allowInternalReadOnlySnapshot && isInternalReadOnlySnapshotStep(step)) {
    return undefined;
  }
  if (tabLocks.readOnly && writesPage(step))
    return `TAB_READ_ONLY: tab is read-only, so ${step.op} is blocked; read it or open another tab to act`;
  if (step.op === "navigate" && !originAllowed(step.url, tabLocks.allowedOrigins))
    return `TAB_ORIGIN_BLOCKED: this tab may only visit ${tabLocks.allowedOrigins?.join(", ")}, not ${step.url}`;
  return undefined;
}

function writesPage(step: BrowserStep): boolean {
  if (READ_ONLY_OPS.has(step.op)) return true;
  if (step.op === "frames") return ["click", "fill", "cdp"].includes(step.action);
  if (step.op === "dialog") return true;
  if (step.op === "cdp") return WRITE_CDP.test(step.method);
  return false;
}

/** Session rules: block the tab's top-level loads, then allow each listed origin above that. */
export function originRules(
  tabId: number,
  origins: readonly string[],
): chrome.declarativeNetRequest.Rule[] {
  const next = () => RULE_BASE + (sequence++ % RULE_SPAN);
  const condition = {
    tabIds: [tabId],
    resourceTypes: ["main_frame"] as chrome.declarativeNetRequest.ResourceType[],
  };
  return [
    {
      id: next(),
      priority: 8,
      action: { type: "block" as chrome.declarativeNetRequest.RuleActionType },
      condition,
    },
    ...origins.map((origin) => ({
      id: next(),
      priority: 9,
      action: { type: "allow" as chrome.declarativeNetRequest.RuleActionType },
      condition: { ...condition, urlFilter: `|${origin}/` },
    })),
  ];
}

export async function setTabLocks(tabId: number, wanted: TabLocks): Promise<void> {
  await restore();
  const origins = wanted.allowedOrigins ? normalOrigins(wanted.allowedOrigins) : undefined;
  if (wanted.allowedOrigins && !origins?.length)
    throw new Error("INVALID_INPUT: allowedOrigins needs at least one http(s) origin");
  const existing = locks.get(tabId);
  const rules = origins ? originRules(tabId, origins) : [];
  const removeRuleIds = existing?.ruleIds ?? [];
  if (rules.length || removeRuleIds.length) {
    const change = {
      ...(removeRuleIds.length ? { removeRuleIds } : {}),
      ...(rules.length ? { addRules: rules } : {}),
    };
    // Installing a new restriction must fail the open if Chrome refuses it; removing old
    // rules after the tab is already narrowing is best-effort.
    if (rules.length) await chrome.declarativeNetRequest.updateSessionRules(change);
    else await chrome.declarativeNetRequest.updateSessionRules(change).catch(() => undefined);
  }
  if (
    wanted.readOnly ||
    origins ||
    wanted.expiresAt !== undefined ||
    wanted.idleTimeoutMs !== undefined ||
    wanted.allowInternalReadOnlySnapshot !== undefined
  )
    locks.set(tabId, {
      ...(wanted.readOnly ? { readOnly: true } : {}),
      ...(origins ? { allowedOrigins: origins } : {}),
      ...(wanted.expiresAt !== undefined ? { expiresAt: wanted.expiresAt } : {}),
      ...(wanted.idleTimeoutMs !== undefined ? { idleTimeoutMs: wanted.idleTimeoutMs } : {}),
      ...(wanted.idleTimeoutMs !== undefined
        ? { lastActiveAt: wanted.lastActiveAt ?? Date.now() }
        : wanted.lastActiveAt !== undefined
          ? { lastActiveAt: wanted.lastActiveAt }
          : {}),
      ...(wanted.allowInternalReadOnlySnapshot ? { allowInternalReadOnlySnapshot: true } : {}),
      ruleIds: rules.map((rule) => rule.id),
    });
  else locks.delete(tabId);
  await save();
}

/**
 * Pure monotonic merge helper: computes a narrowed lock object or throws TabLockError if the
 * requested update attempts to widen readOnly, allowedOrigins, expiresAt, or idleTimeoutMs.
 */
export function computeNarrowedLocks(
  existing: TabLocks | undefined,
  wanted: TabLocks,
  now = Date.now(),
): TabLocks {
  const next: TabLocks = { ...(existing ? { ...existing } : {}) };
  if (existing?.readOnly && wanted.readOnly === false) {
    throw new TabLockError(
      "tab_read_only",
      "TAB_READ_ONLY: cannot widen a read-only tab lock back to writable",
      { reason: "monotonic lock narrowing forbids widening readOnly" },
    );
  }
  if (wanted.readOnly || existing?.readOnly) next.readOnly = true;

  if (wanted.allowedOrigins !== undefined) {
    const requested = normalOrigins(wanted.allowedOrigins);
    if (!requested.length) {
      throw new Error("INVALID_INPUT: allowedOrigins needs at least one http(s) origin");
    }
    if (existing?.allowedOrigins?.length) {
      const current = new Set(existing.allowedOrigins);
      const outside = requested.filter((origin) => !current.has(origin));
      if (outside.length) {
        throw new TabLockError(
          "origin_outside_scope",
          `TAB_ORIGIN_BLOCKED: cannot widen allowedOrigins with ${outside.join(", ")}`,
          { reason: "monotonic lock narrowing forbids adding origins" },
        );
      }
    }
    next.allowedOrigins = requested;
  }

  if (wanted.expiresAt !== undefined) {
    if (existing?.expiresAt !== undefined && wanted.expiresAt > existing.expiresAt) {
      throw new TabLockError(
        "origin_outside_scope",
        "TAB_LOCK_EXPIRED: cannot extend lock expiresAt beyond existing bound",
        { reason: "monotonic lock narrowing forbids extending expiresAt" },
      );
    }
    next.expiresAt = wanted.expiresAt;
  }

  if (wanted.idleTimeoutMs !== undefined) {
    if (!Number.isFinite(wanted.idleTimeoutMs) || wanted.idleTimeoutMs <= 0) {
      throw new Error("INVALID_INPUT: idleTimeoutMs must be a positive number");
    }
    if (existing?.idleTimeoutMs !== undefined && wanted.idleTimeoutMs > existing.idleTimeoutMs) {
      throw new TabLockError(
        "origin_outside_scope",
        "TAB_LOCK_EXPIRED: cannot extend lock idleTimeoutMs beyond existing bound",
        { reason: "monotonic lock narrowing forbids extending idleTimeoutMs" },
      );
    }
    next.idleTimeoutMs = wanted.idleTimeoutMs;
    next.lastActiveAt = existing?.lastActiveAt ?? now;
  }

  if (wanted.allowInternalReadOnlySnapshot !== undefined) {
    next.allowInternalReadOnlySnapshot = wanted.allowInternalReadOnlySnapshot;
  }
  return next;
}

/** Monotonically narrows locks on an already-open or lent tab (never widens). */
export async function narrowTabLocks(tabId: number, wanted: TabLocks): Promise<TabLocks> {
  await restore();
  const next = computeNarrowedLocks(locks.get(tabId), wanted);
  await setTabLocks(tabId, next);
  return next;
}

export async function tabLocks(tabId: number): Promise<TabLocks | undefined> {
  await restore();
  return locks.get(tabId);
}

/** Throws the step's typed lock error (with closed OutcomeCode + next_call) if forbidden. */
export async function assertTabLocks(tabId: number, step: BrowserStep): Promise<void> {
  const current = await tabLocks(tabId);
  const now = Date.now();
  const reason = lockedStep(step, current, now);
  if (reason) {
    if (reason.startsWith("TAB_READ_ONLY:")) {
      throw new TabLockError("tab_read_only", reason, {
        reason: "tab is read-only",
        next_call: "openTab({ readOnly: false })",
      });
    }
    throw new TabLockError("origin_outside_scope", reason, {
      reason: reason.startsWith("TAB_LOCK_EXPIRED:")
        ? "tab lock expired"
        : "url origin outside allowedOrigins",
      next_call: "openTab({ allowedOrigins })",
    });
  }
  if (current && typeof current.idleTimeoutMs === "number") {
    const record = locks.get(tabId);
    if (record) record.lastActiveAt = now;
  }
  // The whole browser, not one tab: the user chose read-only permissions for this run.
  if (writesPage(step) && (await engineConfig.pageWritesLocked?.().catch(() => false)))
    throw new TabLockError(
      "permission_read_only",
      `PERMISSION_READ_ONLY: permissions are read-only, so ${step.op} is blocked; change permissions in Settings to act`,
      {
        reason: "browser permissions are read-only",
        next_call: "settings.permissions",
      },
    );
}

async function release(tabId: number): Promise<void> {
  await restore();
  const record = locks.get(tabId);
  if (!record) return;
  locks.delete(tabId);
  if (record.ruleIds.length)
    await chrome.declarativeNetRequest
      .updateSessionRules({ removeRuleIds: record.ruleIds })
      .catch(() => undefined);
  await save();
}

/**
 * Chrome swapped a tab id (Memory Saver discard, prerender): the read-only/origin locks and the
 * DNR session rules follow the live tab id instead of silently dropping off it. If `currentUrl`
 * (or the tab's live URL) is outside `allowedOrigins`, the swap fails closed.
 */
export async function replaceTabLocks(
  removedTabId: number,
  addedTabId: number,
  currentUrl?: string,
): Promise<void> {
  if (removedTabId === addedTabId) return;
  await restore();
  const record = locks.get(removedTabId);
  if (!record) return;
  const checkUrl =
    currentUrl ??
    (await chrome.tabs
      ?.get?.(addedTabId)
      .then((tab) => tab?.pendingUrl || tab?.url || undefined)
      .catch(() => undefined));
  if (checkUrl && !originAllowed(checkUrl, record.allowedOrigins)) {
    throw new TabLockError(
      "origin_outside_scope",
      `TAB_ORIGIN_BLOCKED: prerender/tab swap landed on ${checkUrl} outside ${record.allowedOrigins?.join(", ")}`,
      { reason: "prerender swap origin check failed", next_call: "openTab({ allowedOrigins })" },
    );
  }
  locks.delete(removedTabId);
  const rules = record.allowedOrigins ? originRules(addedTabId, record.allowedOrigins) : [];
  const removeRuleIds = record.ruleIds ?? [];
  if (rules.length || removeRuleIds.length) {
    const change = {
      ...(removeRuleIds.length ? { removeRuleIds } : {}),
      ...(rules.length ? { addRules: rules } : {}),
    };
    // Installing a new restriction must fail the open if Chrome refuses it; removing old
    // rules after the tab is already narrowing is best-effort.
    if (rules.length) await chrome.declarativeNetRequest.updateSessionRules(change);
    else await chrome.declarativeNetRequest.updateSessionRules(change).catch(() => undefined);
  }
  locks.set(addedTabId, {
    ...(record.readOnly ? { readOnly: true } : {}),
    ...(record.allowedOrigins ? { allowedOrigins: record.allowedOrigins } : {}),
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(record.idleTimeoutMs !== undefined ? { idleTimeoutMs: record.idleTimeoutMs } : {}),
    ...(record.lastActiveAt !== undefined ? { lastActiveAt: record.lastActiveAt } : {}),
    ...(record.allowInternalReadOnlySnapshot ? { allowInternalReadOnlySnapshot: true } : {}),
    ruleIds: rules.map((rule) => rule.id),
  });
  await save();
}

function restore(): Promise<void> {
  restored ??= (async () => {
    const stored = (await chrome.storage?.session?.get(STORAGE_KEY).catch(() => ({}))) as
      Record<string, unknown> | undefined;
    const entries = stored?.[STORAGE_KEY];
    if (!Array.isArray(entries)) return;
    for (const [tabId, record] of entries as [number, TabLocks & { ruleIds: number[] }][])
      if (!locks.has(tabId)) locks.set(tabId, record);
    sequence = Math.max(
      sequence,
      ...[...locks.values()].flatMap((r) => r.ruleIds.map((id) => id - RULE_BASE + 1)),
    );
  })();
  return restored;
}

async function save(): Promise<void> {
  await chrome.storage?.session?.set({ [STORAGE_KEY]: [...locks] }).catch(() => undefined);
}

onEngineInstall(() => {
  chrome.tabs.onRemoved.addListener((tabId) => void release(tabId));
  chrome.tabs.onReplaced?.addListener(
    (addedTabId, removedTabId) => void replaceTabLocks(removedTabId, addedTabId),
  );
});
