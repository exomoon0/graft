import type { CheckoutOrder, HandoffStatus } from "@browserkit/protocol";

// Pending hand-offs by tab, so the tab list, `graft tabs`, `graft status` and the cursor box can
// all say "Waiting on you: <msg>". No Chrome calls here: readers import it without side effects.

const pending = new Map<number, HandoffStatus>();

export function beginHandoff(
  tabId: number,
  message: string,
  startedAt = Date.now(),
  extra: {
    kind?: string;
    chatId?: string;
    order?: CheckoutOrder;
    previousTotal?: string;
  } = {},
): HandoffStatus {
  const status: HandoffStatus = {
    message: message.slice(0, 2000),
    startedAt,
    ...(extra.kind ? { kind: extra.kind.slice(0, 40) } : {}),
    ...(extra.chatId ? { chatId: extra.chatId.slice(0, 200) } : {}),
    ...(extra.order ? { order: extra.order } : {}),
    ...(extra.previousTotal ? { previousTotal: extra.previousTotal.slice(0, 40) } : {}),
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
