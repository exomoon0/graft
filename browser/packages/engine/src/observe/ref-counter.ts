// Element refs never repeat within a tab. Each read takes the next ids from a monotonic per-tab
// counter, so an id printed by an older page state can never come back pointing at a different
// element: after a re-render the old id is simply absent from the new snapshot and fails as
// STALE_REF naming itself. Kept apart from the observation module so ref resolution and tests can
// ask without importing the whole observer.

const MAX_TRACKED_TABS = 512;

/** The next numeric suffix for a tab, counting up from 0; the counter is never reset. */
export function nextTabRefNumber(tabKey: string): number {
  const existing = counters.get(tabKey);
  const next = existing ?? 0;
  counters.delete(tabKey);
  counters.set(tabKey, next + 1);
  while (counters.size > MAX_TRACKED_TABS) {
    const oldest = counters.keys().next().value;
    if (oldest === undefined) break;
    counters.delete(oldest);
  }
  return next;
}

const counters = new Map<string, number>();

/** The next ref for a tab with an optional frame prefix ("f1:" -> "f1:e17"). */
export function allocateTabRef(tabKey: string, prefix = ""): string {
  return `${prefix}e${nextTabRefNumber(tabKey)}`;
}

/** How many refs a tab has issued so far, for diagnostics and tests. */
export function tabRefCount(tabKey: string): number {
  return counters.get(tabKey) ?? 0;
}

/** Drops one tab's counter when the tab itself is gone; a new incarnation has its own key. */
export function forgetTabRefs(tabKey: string): void {
  counters.delete(tabKey);
}

/** Test hook: clear every tab's counter. */
export function resetTabRefs(): void {
  counters.clear();
}
