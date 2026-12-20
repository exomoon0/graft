// Page-side text cache for one frame evaluation. Snapshot scans and action-directory scans walk
// the same element more than once (own label, accessible name, pseudo text); caching those reads
// for the length of a single synchronous evaluation avoids repeated layout-bound innerText reads.
// Callers create the cache at the start of the evaluation and clear it in a finally block, so a
// value never crosses scans, frames or navigations.

export interface RootTextCache {
  own: WeakMap<Element, string>;
  inner: WeakMap<Element, string>;
  content: WeakMap<Element, string>;
  pseudo: WeakMap<Element, string>;
}

export function createRootTextCache(): RootTextCache {
  return {
    own: new WeakMap<Element, string>(),
    inner: new WeakMap<Element, string>(),
    content: new WeakMap<Element, string>(),
    pseudo: new WeakMap<Element, string>(),
  };
}

export function clearRootTextCache(cache: RootTextCache): void {
  cache.own = new WeakMap<Element, string>();
  cache.inner = new WeakMap<Element, string>();
  cache.content = new WeakMap<Element, string>();
  cache.pseudo = new WeakMap<Element, string>();
}

/** Raw `textContent ?? ""` for the scan's structural checks. */
export function rootTextContent(element: Element, cache?: RootTextCache): string {
  if (!cache) return element.textContent ?? "";
  const known = cache.content.get(element);
  if (known !== undefined) return known;
  const value = element.textContent ?? "";
  cache.content.set(element, value);
  return value;
}

/** `innerText || ""` (no textContent fallback), for control labels that only trust rendered text. */
export function rootInnerText(element: Element, cache?: RootTextCache): string {
  if (!cache) return (element as HTMLElement).innerText || "";
  const known = cache.inner.get(element);
  if (known !== undefined) return known;
  const value = (element as HTMLElement).innerText || "";
  cache.inner.set(element, value);
  return value;
}

/** `innerText || textContent || ""`, the element's own readable text. */
export function rootOwnText(element: Element, cache?: RootTextCache): string {
  if (!cache) return (element as HTMLElement).innerText || element.textContent || "";
  const known = cache.own.get(element);
  if (known !== undefined) return known;
  const inner = rootInnerText(element, cache);
  const value = inner || rootTextContent(element, cache);
  cache.own.set(element, value);
  return value;
}
