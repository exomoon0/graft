// Runtime half of the pre-action sweeper: one bounded look at the tab when the agent's own action
// was blocked, one DOM dismissal of an ordinary promo or tutorial, then the action runs once more.

import { controlOf, handoffActive } from "./native-browser-control.js";
import { engineConfig } from "./engine-config.js";
import { evalIsolated, isolatedContext } from "./cdp/isolated-world.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import {
  SWEEP_SCAN,
  obstructionKind,
  sweepDecision,
  sweepClickExpression,
  SWEEPER_KEY,
  type SweepControl,
} from "./native-browser-sweeper.js";

const PER_PAGE_MS = 8_000;
const sweptAt = new Map<number, number>();

interface ScanAnswer {
  kindText?: string;
  covering?: boolean;
  controls?: SweepControl[];
}

export interface SweepResult {
  swept: boolean;
  kind?: string;
  label?: string;
  reason?: string;
  /** A re-scan after clicking found nothing covering left. */
  verified?: boolean;
}

/** The user's sweeper preference: off unless they turned it on. */
export async function sweeperOn(): Promise<boolean> {
  const saved = (await chrome.storage.local.get(SWEEPER_KEY).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return saved[SWEEPER_KEY] === true;
}

/** The control and point to click on this tab, or why nothing should be clicked. */
export function sweepPlan(
  scan: ScanAnswer | null,
  options: { enabled: boolean; text?: string; tried?: readonly string[] },
): SweepResult {
  const tried = new Set(options.tried ?? []);
  const controls = (Array.isArray(scan?.controls) ? scan.controls : []).filter(
    (control) => !tried.has(control.label),
  );
  const text = options.text ?? scan?.kindText;
  const kind = obstructionKind(text ?? "");
  const decision = sweepDecision({
    enabled: options.enabled,
    ...(kind ? { kind } : {}),
    covering: scan?.covering === true,
    controls,
    ...(text ? { text } : {}),
  });
  if (!decision.sweep || !decision.choice) return { swept: false, reason: decision.reason };
  return {
    swept: true,
    kind: kind ?? "overlay",
    label: decision.choice.control.label,
  };
}

export function maySweepTab(tabId: number): boolean {
  return !handoffActive(tabId) && controlOf(tabId) !== "user";
}

async function dismiss(
  tabId: number,
  control: SweepControl,
  revalidate: (tabId: number) => Promise<void>,
): Promise<boolean> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const contextId = await isolatedContext(debuggee);
    if (contextId === undefined) return false;
    await revalidate(tabId);
    if (!(await sweeperOn()) || (await engineConfig.pageWritesLocked?.()) || !maySweepTab(tabId))
      return false;
    const result = await evalIsolated<{ result?: { value?: boolean } }>(debuggee, {
      contextId,
      expression: sweepClickExpression(control),
      returnByValue: true,
    });
    return result?.result?.value === true;
  });
}

/**
 * Closes one covering promo or tour on this tab, if any and if allowed. One sweep
 * per page per few seconds; the caller's action runs either way.
 */
export async function sweepObstructions(
  tabId: number,
  revalidate: (tabId: number) => Promise<void>,
): Promise<SweepResult> {
  if (!(await sweeperOn().catch(() => false))) return { swept: false, reason: "off" };
  if (!maySweepTab(tabId)) return { swept: false, reason: "human control" };
  const last = sweptAt.get(tabId) ?? 0;
  if (Date.now() - last < PER_PAGE_MS) return { swept: false, reason: "already looked" };
  sweptAt.set(tabId, Date.now());
  const scanTab = () =>
    withBrowserDebugger(tabId, async (debuggee) => {
      const answer = (await evalIsolated<{ result?: { value?: ScanAnswer | null } }>(debuggee, {
        expression: SWEEP_SCAN,
        returnByValue: true,
      })) as { result?: { value?: ScanAnswer | null } } | undefined;
      return answer?.result?.value ?? null;
    });
  try {
    const scan = await scanTab();
    const plan = sweepPlan(scan, { enabled: true });
    if (!plan.swept) return plan;
    const point = scan?.controls?.find((control) => control.label === plan.label);
    if (!point || !(await dismiss(tabId, point, revalidate)))
      return { swept: false, reason: "the control is no longer safe to dismiss" };
    return { ...plan, verified: false };
  } catch {
    return { swept: false, reason: "the page could not be read" };
  }
}

const SWEEP_AFTER = new Set([
  "click",
  "fill",
  "press",
  "hold",
  "paste",
  "pointer",
  "keys",
  "upload",
]);

/**
 * Runs the sweep for an action that was just blocked by a covering overlay. Only a blocked action
 * brings it here, so the agent's own click on a banner's Reject is never pre-empted.
 */
export async function sweepBlockedAction(
  step: {
    op: string;
    target?: { tabId?: number };
  },
  revalidate: (tabId: number) => Promise<void>,
): Promise<SweepResult | undefined> {
  if (!SWEEP_AFTER.has(step.op) || step.target?.tabId === undefined) return undefined;
  return sweepObstructions(step.target.tabId, revalidate);
}
