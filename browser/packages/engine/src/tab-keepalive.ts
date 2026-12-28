// Per-tab background lifecycle control ("live" | "throttled" | "frozen").
// Keeps watcher or background agent tabs active without Chrome throttling or freezing them,
// or explicitly freezes idle background tabs to reduce resource usage.

export const TAB_KEEP_MODES = ["live", "throttled", "frozen"] as const;
export type TabKeepMode = (typeof TAB_KEEP_MODES)[number];

export interface TabKeepPorts {
  setLifecycleState: (tabId: number, state: "active" | "frozen") => Promise<void>;
  holdDebugger: (tabId: number, hold: boolean) => void;
}

const modes = new Map<number, TabKeepMode>();

/** Validates a keepalive mode string; throws a concise error on invalid input. */
export function parseTabKeepMode(raw: string | undefined): TabKeepMode {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if ((TAB_KEEP_MODES as readonly string[]).includes(value)) return value as TabKeepMode;
  throw new Error(
    `INVALID_INPUT: tab keep mode must be one of ${TAB_KEEP_MODES.join("|")} (got ${JSON.stringify(raw ?? "")})`,
  );
}

/**
 * Applies and records a background keepalive mode for `tabId`:
 * - `live`: holds debugger attachment and forces `Page.setWebLifecycleState("active")`
 * - `throttled`: releases hold so Chrome applies default background throttling
 * - `frozen`: releases hold and requests `Page.setWebLifecycleState("frozen")`
 */
export async function setTabKeepMode(
  tabId: number,
  mode: TabKeepMode,
  ports: TabKeepPorts,
): Promise<{ tabId: number; mode: TabKeepMode; lifecycleState?: "active" | "frozen" }> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) {
    throw new Error(`INVALID_INPUT: tabId must be a non-negative integer (got ${String(tabId)})`);
  }
  const parsed = parseTabKeepMode(mode);
  modes.set(tabId, parsed);
  if (parsed === "live") {
    ports.holdDebugger(tabId, true);
    await ports.setLifecycleState(tabId, "active");
    return { tabId, mode: parsed, lifecycleState: "active" };
  }
  ports.holdDebugger(tabId, false);
  if (parsed === "frozen") {
    await ports.setLifecycleState(tabId, "frozen");
    return { tabId, mode: parsed, lifecycleState: "frozen" };
  }
  return { tabId, mode: parsed };
}

export function getTabKeepMode(tabId: number): TabKeepMode {
  return modes.get(tabId) ?? "throttled";
}

export function forgetTabKeepMode(tabId: number): void {
  modes.delete(tabId);
}

export function listTabKeepModes(): Array<{ tabId: number; mode: TabKeepMode }> {
  return [...modes.entries()].map(([tabId, mode]) => ({ tabId, mode }));
}

export async function reapplyTabKeepMode(tabId: number, ports: TabKeepPorts): Promise<void> {
  const mode = modes.get(tabId);
  if (!mode || mode === "throttled") return;
  await setTabKeepMode(tabId, mode, ports);
}
