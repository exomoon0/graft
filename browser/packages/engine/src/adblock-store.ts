// Local cache for the parsed ads/tracking filter list. The bundled list is compiled once on the
// first enabled use and stored in chrome.storage.local; later starts reuse the cache. Any read,
// write or parse failure falls back safely (cache -> bundled list -> no rules), never throwing.

import { DEFAULT_FILTER_LIST } from "./adblock-defaults.js";
import { emptyFilterSet, parseFilterList, type AdBlockFilterSet } from "./adblock-filter.js";

export const AD_BLOCK_CACHE_KEY = "graft-adblock-filter-cache";
const CACHE_VERSION = 1;

interface CachedFilter {
  version: number;
  text: string;
  savedAt: number;
}

let memo: { source: "cache" | "bundled" | "empty"; filter: AdBlockFilterSet } | undefined;

function usable(filter: AdBlockFilterSet): boolean {
  return filter.network.length > 0 || filter.cosmetic.length > 0;
}

async function readCachedText(): Promise<string | undefined> {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage?.get) return undefined;
  try {
    const all = (await storage.get(AD_BLOCK_CACHE_KEY)) as Record<string, unknown>;
    const cached = all?.[AD_BLOCK_CACHE_KEY] as Partial<CachedFilter> | undefined;
    if (
      cached &&
      cached.version === CACHE_VERSION &&
      typeof cached.text === "string" &&
      cached.text.trim()
    )
      return cached.text;
  } catch {
    /* Cache unavailable: compile the bundled list instead. */
  }
  return undefined;
}

async function writeCachedText(text: string): Promise<void> {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage?.set) return;
  const payload: CachedFilter = { version: CACHE_VERSION, text, savedAt: Date.now() };
  await storage.set({ [AD_BLOCK_CACHE_KEY]: payload }).catch(() => undefined);
}

/**
 * Loads the active filter set: local cache first, bundled list on first use (written to cache),
 * and an empty allow-all set if nothing usable can be parsed.
 */
export async function loadAdBlockFilter(): Promise<AdBlockFilterSet> {
  if (memo) return memo.filter;
  const cachedText = await readCachedText();
  let filter = cachedText ? parseFilterList(cachedText) : emptyFilterSet();
  let source: "cache" | "bundled" | "empty" = cachedText && usable(filter) ? "cache" : "bundled";
  if (!usable(filter)) {
    filter = parseFilterList(DEFAULT_FILTER_LIST);
    source = usable(filter) ? "bundled" : "empty";
  }
  if (source === "empty") {
    memo = { source, filter: emptyFilterSet() };
    return memo.filter;
  }
  memo = { source, filter };
  if (source === "bundled") void writeCachedText(DEFAULT_FILTER_LIST);
  return filter;
}

/** The source of the loaded filter set (tests/diagnostics). */
export function adBlockFilterSource(): "cache" | "bundled" | "empty" | undefined {
  return memo?.source;
}

/** Tests only: forget the in-memory parsed filter so the next load re-reads the cache. */
export function resetAdBlockFilterMemoForTest(): void {
  memo = undefined;
}
