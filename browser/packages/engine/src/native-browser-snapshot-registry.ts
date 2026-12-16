// Which snapshots still name a live read of a target. A target's refs used to be valid only while
// its snapshot was the latest one; a scoped read (a selector, a subtree, interactive only) then
// retired the full-tree refs the agent still held. Every agent read now registers its id here,
// so a ref resolves from its own read as long as that read is one of the target's recent ones.
// Internal lookup reads (resolving a locator's role and name) get their own bounded validity set
// so they never evict the agent's reads. Kept apart from the observation module so the ref
// resolver can ask without importing it back.

/** How many agent reads of one target stay usable. Older ids answer STALE_REF. */
export const MAX_VALID_SNAPSHOTS = 8;
/** How many internal lookup reads of one target stay usable. */
export const MAX_LOOKUP_SNAPSHOTS = 16;

import type { AxRef } from "./native-browser-common.js";

const valid = new Map<string, string[]>();
const lookupValid = new Map<string, string[]>();
const maps = new Map<string, Map<string, AxRef>>();

export function registerSnapshot(key: string, snapshotId: string, refs?: Map<string, AxRef>): void {
  const ids = valid.get(key) ?? [];
  const next = ids.filter((id) => id !== snapshotId);
  next.push(snapshotId);
  while (next.length > MAX_VALID_SNAPSHOTS) next.shift();
  valid.set(key, next);
  if (refs) maps.set(snapshotId, refs);
  pruneMaps();
}

/** An engine-internal read used to resolve a locator: valid for refs, but never retires the agent's. */
export function registerLookupSnapshot(
  key: string,
  snapshotId: string,
  refs?: Map<string, AxRef>,
): void {
  const ids = lookupValid.get(key) ?? [];
  const next = ids.filter((id) => id !== snapshotId);
  next.push(snapshotId);
  while (next.length > MAX_LOOKUP_SNAPSHOTS) next.shift();
  lookupValid.set(key, next);
  if (refs) maps.set(snapshotId, refs);
  pruneMaps();
}

export function unregisterSnapshot(key: string, snapshotId: string): void {
  let removed = false;
  const ids = valid.get(key);
  if (ids) {
    const next = ids.filter((id) => id !== snapshotId);
    if (next.length) valid.set(key, next);
    else valid.delete(key);
    removed = next.length !== ids.length;
  }
  const lookups = lookupValid.get(key);
  if (lookups) {
    const next = lookups.filter((id) => id !== snapshotId);
    if (next.length) lookupValid.set(key, next);
    else lookupValid.delete(key);
    removed = removed || next.length !== lookups.length;
  }
  if (removed || (!ids && !lookups)) maps.delete(snapshotId);
}

/** The ref map a read kept, wherever its snapshot lives (full tree or a scoped read). */
export function snapshotRefMap(snapshotId: string): Map<string, AxRef> | undefined {
  return maps.get(snapshotId);
}

function pruneMaps(): void {
  const live = new Set([...valid.values()].flat());
  for (const ids of lookupValid.values()) for (const id of ids) live.add(id);
  for (const id of maps.keys()) if (!live.has(id)) maps.delete(id);
}

export function isSnapshotValid(key: string, snapshotId: string): boolean {
  // Strictly this target's reads: a chat can never spend another chat's ref, even when both
  // read the same tab.
  return (
    valid.get(key)?.includes(snapshotId) === true ||
    lookupValid.get(key)?.includes(snapshotId) === true
  );
}

export function latestRegistered(key: string): string | undefined {
  return valid.get(key)?.at(-1);
}

export function forgetSnapshots(key: string): void {
  valid.delete(key);
  lookupValid.delete(key);
}

export function resetSnapshotRegistry(): void {
  valid.clear();
  lookupValid.clear();
  maps.clear();
}

/** How many targets have a registered read, for tests and diagnostics. */
export function snapshotRegistrySize(): number {
  return valid.size;
}
