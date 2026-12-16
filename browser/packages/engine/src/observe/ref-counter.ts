// Element refs never repeat within a tab. Each read takes fresh ids for new elements from a
// monotonic per-tab counter, so an id printed for one element can never come back pointing at a
// different element. Each frame prefix ("f1:") has its own counter, so a frame's ids stay local
// to that frame (f1:e0, f1:e1) and ordinary reads do not renumber another frame's elements.
// Kept apart from the observation module so ref resolution and tests can ask without importing
// the whole observer.

const MAX_TRACKED_TABS = 512;

const counters = new Map<string, Map<string, number>>();

function tabCounters(tabKey: string): Map<string, number> {
  let found = counters.get(tabKey);
  if (found) {
    counters.delete(tabKey);
    counters.set(tabKey, found);
    return found;
  }
  found = new Map();
  counters.set(tabKey, found);
  while (counters.size > MAX_TRACKED_TABS) {
    const oldest = counters.keys().next().value;
    if (oldest === undefined) break;
    counters.delete(oldest);
  }
  return found;
}

/** The next numeric suffix for a tab and frame prefix ("" for the root frame), from 0. */
export function nextTabRefNumber(tabKey: string, prefix = ""): number {
  const bucket = tabCounters(tabKey);
  const next = bucket.get(prefix) ?? 0;
  bucket.set(prefix, next + 1);
  return next;
}

/** The next ref for a tab with an optional frame prefix ("f1:" -> "f1:e17"). */
export function allocateTabRef(tabKey: string, prefix = ""): string {
  return `${prefix}e${nextTabRefNumber(tabKey, prefix)}`;
}

/** How many refs a tab has issued so far, for diagnostics and tests. */
export function tabRefCount(tabKey: string, prefix?: string): number {
  const bucket = counters.get(tabKey);
  if (!bucket) return 0;
  if (prefix !== undefined) return bucket.get(prefix) ?? 0;
  let total = 0;
  for (const value of bucket.values()) total += value;
  return total;
}

/** Drops one tab's counter when the tab itself is gone; a new incarnation has its own key. */
export function forgetTabRefs(tabKey: string): void {
  counters.delete(tabKey);
}

/** Test hook: clear every tab's counter. */
export function resetTabRefs(): void {
  counters.clear();
}
