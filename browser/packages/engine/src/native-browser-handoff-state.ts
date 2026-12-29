import type { CheckoutOrder, HandoffStatus } from "@browserkit/protocol";

// Pending hand-offs by tab, so the tab list, `graft tabs`, `graft status` and the cursor box can
// all say "Waiting on you: <msg>". No Chrome calls here: readers import it without side effects.

const pending = new Map<number, HandoffStatus>();
const reclaimedOffline = new Set<number>();

export interface ReconnectHandoffSnapshot {
  tabId: number;
  status: HandoffStatus;
}

export function beginHandoff(
  tabId: number,
  message: string,
  startedAt = Date.now(),
  extra: {
    kind?: string;
    chatId?: string;
    order?: CheckoutOrder;
    previousTotal?: string;
    actionLabel?: string;
    expectedAccount?: string;
    confirmation?: string;
    expectedUrl?: string;
    expectedOrigin?: string;
    choices?: string[];
  } = {},
): HandoffStatus {
  const status: HandoffStatus = {
    message: message.slice(0, 2000),
    startedAt,
    ...(extra.kind ? { kind: extra.kind.slice(0, 40) } : {}),
    ...(extra.chatId ? { chatId: extra.chatId.slice(0, 200) } : {}),
    ...(extra.order ? { order: extra.order } : {}),
    ...(extra.previousTotal ? { previousTotal: extra.previousTotal.slice(0, 40) } : {}),
    ...(extra.actionLabel ? { actionLabel: extra.actionLabel.slice(0, 80) } : {}),
    ...(extra.expectedAccount ? { expectedAccount: extra.expectedAccount.slice(0, 200) } : {}),
    ...(extra.confirmation ? { confirmation: extra.confirmation.slice(0, 300) } : {}),
    ...(extra.expectedUrl ? { expectedUrl: extra.expectedUrl.slice(0, 2048) } : {}),
    ...(extra.expectedOrigin ? { expectedOrigin: extra.expectedOrigin.slice(0, 300) } : {}),
    ...(extra.choices?.length ? { choices: extra.choices.slice(0, 12) } : {}),
  };
  pending.set(tabId, status);
  return status;
}

export function endHandoff(tabId: number): void {
  pending.delete(tabId);
}

/** The pending hand-off in this tab, if the agent is waiting on the user there. */
export function handoffFor(tabId: number): HandoffStatus | undefined {
  return pending.get(tabId);
}

/** Every pending hand-off, for status lines. */
export function pendingHandoffs(): Array<{ tabId: number } & HandoffStatus> {
  return [...pending].map(([tabId, status]) => ({ tabId, ...status }));
}

/** Snapshot pending hand-offs so they survive an extension reconnect (#977). */
export function exportHandoffs(): ReconnectHandoffSnapshot[] {
  return [...pending].map(([tabId, status]) => ({ tabId, status: { ...status } }));
}

/** Restore pending hand-offs after an extension reconnect, skipping stale entries when capped. */
export function restoreHandoffs(
  entries: readonly ReconnectHandoffSnapshot[],
  now = Date.now(),
  maxAgeMs?: number,
): number {
  let restored = 0;
  for (const entry of entries) {
    if (typeof maxAgeMs === "number" && maxAgeMs > 0 && now - entry.status.startedAt >= maxAgeMs) {
      continue;
    }
    if (!pending.has(entry.tabId)) {
      pending.set(entry.tabId, { ...entry.status });
      restored += 1;
    }
  }
  return restored;
}

/** Marks a tab reclaimed while the extension was offline so it is never re-lent (#970). */
export function markTabReclaimedOffline(tabId: number): void {
  reclaimedOffline.add(tabId);
}

/** True when the tab was reclaimed offline and must not be re-lent automatically (#970). */
export function isTabReclaimedOffline(tabId: number): boolean {
  return reclaimedOffline.has(tabId);
}

/** Clears the reclaimed-offline mark (e.g., when a tab is closed or explicitly re-claimed). */
export function clearReclaimedOffline(tabId: number): void {
  reclaimedOffline.delete(tabId);
}
