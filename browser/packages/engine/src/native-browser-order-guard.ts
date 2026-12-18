// Approved checkout totals: when the user approves a hand-off carrying a structured order, the
// approved total is remembered per tab. Before a later step that writes, the page's current
// checkout total is re-read once and compared: a changed total stops the step before it can
// commit and asks the agent to approve the new total with another hand-off.
import type { CheckoutOrder } from "@browserkit/protocol";
import { orderTotalChanged, parseOrderAmount } from "@browserkit/protocol";
import { evalIsolated } from "./cdp/isolated-world.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { checkoutCollect, checkoutOf } from "./native-browser-round3.js";

interface ApprovedOrder {
  order: CheckoutOrder;
  total: string | number;
  approvedAt: number;
}

const approved = new Map<number, ApprovedOrder>();

/** Remember the order total the user just approved for this tab. */
export function rememberApprovedOrder(tabId: number, order: CheckoutOrder): void {
  if (order.total === undefined) return;
  approved.set(tabId, { order, total: order.total, approvedAt: Date.now() });
}

export function forgetApprovedOrder(tabId: number): void {
  approved.delete(tabId);
}

export function approvedOrderFor(tabId: number): ApprovedOrder | undefined {
  return approved.get(tabId);
}

/** The previously approved total when a new order request proposes a different total. */
export function orderChangeForHandoff(
  tabId: number,
  order: CheckoutOrder | undefined,
): string | undefined {
  if (!order?.total) return undefined;
  const prior = approved.get(tabId);
  if (!prior || !orderTotalChanged({ total: prior.total }, order)) return undefined;
  return String(prior.total);
}

/** Test seam: reset all remembered approvals. */
export function clearApprovedOrders(): void {
  approved.clear();
}

/**
 * Reads the tab's current checkout total in the isolated world. Undefined when the page shows
 * no detectable total or the tab cannot be probed (never blocks ordinary work on a guess).
 */
export async function probeCheckoutTotal(tabId: number): Promise<string | undefined> {
  const raw = await withBrowserDebugger(tabId, async (debuggee) => {
    const answer = (await evalIsolated(
      debuggee,
      { expression: `(${checkoutCollect.toString()})()`, returnByValue: true },
      { label: "checkoutTotal", ms: 5_000 },
    )) as { result?: { value?: unknown } } | undefined;
    return answer?.result?.value;
  }).catch(() => undefined);
  if (!raw || typeof raw !== "object") return undefined;
  try {
    return checkoutOf(raw as Parameters<typeof checkoutOf>[0]).amounts.total;
  } catch {
    return undefined;
  }
}

/**
 * Before a later write step: if the user approved an order total and the page now shows a
 * different total, flag it and stop before committing. Returns the approved total unchanged.
 */
export async function recheckApprovedOrder(tabId: number): Promise<string | undefined> {
  const prior = approved.get(tabId);
  if (!prior) return undefined;
  const current = await probeCheckoutTotal(tabId);
  if (!current) return undefined;
  if (!orderTotalChanged({ total: prior.total }, { total: current })) return undefined;
  throw new Error(
    `EXPECTATION_FAILED: ORDER_TOTAL_CHANGED: the page total is now ${current}, not the approved ${prior.total}. ` +
      "Stop and get fresh approval for the new total with bu.handoff(..., {kind: 'cliff-edge', order: {...}}) before continuing.",
  );
}

/** For tests: true when two totals are numerically equivalent. */
export function sameOrderTotal(left: unknown, right: unknown): boolean {
  if (parseOrderAmount(left) === undefined || parseOrderAmount(right) === undefined)
    return String(left).trim() === String(right).trim();
  return !orderTotalChanged(
    { total: left as string | number },
    { total: right as string | number },
  );
}

/** Runs the approved-order recheck, then the write-step network hook when it passes. */
export async function guardWriteStep(tabId: number, beforeStep: () => void): Promise<void> {
  await recheckApprovedOrder(tabId);
  beforeStep();
}
