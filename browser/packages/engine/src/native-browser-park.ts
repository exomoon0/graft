// Parking owned background tabs: Chrome discards the tab's renderer (its memory and CPU) while
// the tab, URL, group and ownership stay. The next attach revives it transparently in the
// background (reviveDiscardedTab), so parking never looks like a closed tab to the agent.
// Nothing runs until a call or the idle alarm asks; Chrome is injected so tests can stub it.

export const PARK_IDLE_MINUTES_KEY = "browserkit-park-idle-minutes";

export interface ParkableTab {
  id?: number | undefined;
  active?: boolean | undefined;
  pinned?: boolean | undefined;
  audible?: boolean | undefined;
  discarded?: boolean | undefined;
  autoDiscardable?: boolean | undefined;
  status?: string | undefined;
  url?: string | undefined;
  title?: string | undefined;
}

export interface ParkChrome {
  tabs: {
    get(tabId: number): Promise<ParkableTab | undefined>;
    discard(tabId: number): Promise<ParkableTab | undefined>;
  };
  now?: () => number;
}

export type ParkReason =
  | "not_owned"
  | "active"
  | "pinned"
  | "audible"
  | "protected"
  | "busy"
  | "loading"
  | "missing"
  | "failed";

export interface ParkResult {
  tabId: number;
  parked: boolean;
  discarded?: boolean;
  already?: boolean;
  reason?: ParkReason;
  url?: string;
  error?: string;
}

export interface ParkEligibility {
  owned: boolean;
  /** Marked guarded by a hand-off, recording or other user-visible work. */
  guarded?: boolean;
  closing?: boolean;
  now?: number;
  idleMs?: number;
  touchedAt?: number;
}

/** Why a tab cannot be parked, or undefined when it is an idle, owned, background tab. */
export function parkIneligibleReason(
  tab: ParkableTab | undefined,
  options: ParkEligibility,
): ParkReason | undefined {
  if (!options.owned) return "not_owned";
  if (!tab || tab.id === undefined) return "missing";
  if (tab.active) return "active";
  if (tab.pinned) return "pinned";
  if (tab.audible) return "audible";
  if (tab.autoDiscardable === false) return "protected";
  if (tab.status === "loading") return "loading";
  if (options.guarded || options.closing) return "busy";
  if (options.idleMs !== undefined) {
    const now = options.now ?? Date.now();
    const touched = options.touchedAt ?? 0;
    if (now - touched < Math.max(0, options.idleMs)) return "busy";
  }
  return undefined;
}

interface DiscardTabs {
  get(tabId: number): Promise<ParkableTab | undefined>;
  discard(tabId: number): Promise<ParkableTab | undefined>;
}

/** Discards one eligible tab after detaching the engine from it; the tab stays open. */
export async function parkTabWith(
  tabs: DiscardTabs,
  tabId: number,
  options: ParkEligibility & { detach?: (tabId: number) => Promise<void> },
): Promise<ParkResult> {
  const tab = await tabs.get(tabId).catch(() => undefined);
  if (tab?.discarded)
    return {
      tabId,
      parked: true,
      discarded: true,
      already: true,
      ...(tab.url ? { url: tab.url } : {}),
    };
  const reason = parkIneligibleReason(tab, options);
  if (reason) return { tabId, parked: false, reason, ...(tab?.url ? { url: tab.url } : {}) };
  await options.detach?.(tabId).catch(() => undefined);
  try {
    const done = await tabs.discard(tabId);
    const after = done ?? (await tabs.get(tabId).catch(() => undefined));
    if (!after || after.discarded === false) {
      return { tabId, parked: false, reason: "failed", error: "Chrome did not discard the tab" };
    }
    return { tabId, parked: true, discarded: true, ...(after.url ? { url: after.url } : {}) };
  } catch (error) {
    return {
      tabId,
      parked: false,
      reason: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Reads the auto-park idle minutes (0 disables the alarm); bad values are treated as off. */
export async function parkIdleMinutes(): Promise<number> {
  const stored = (await chrome.storage.local
    .get(PARK_IDLE_MINUTES_KEY)
    .catch(() => ({}))) as Record<string, unknown>;
  const minutes = Number(stored[PARK_IDLE_MINUTES_KEY] ?? 0);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}
