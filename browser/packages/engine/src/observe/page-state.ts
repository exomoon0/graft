// Page-side loading/dialog flags for observation. Serialised into the scan evaluate, so the
// function stays self-contained: a delayed feed behind an inert/aria-hidden <main> must be told
// apart from a page blocked by an open dialog. A loading timeline has no modal; a blocked page
// has one. Both are reported with the read result.

export interface PageStateFlags {
  loading: boolean;
  dialog: boolean;
}

export function pageStateFlags(doc: Document): PageStateFlags {
  const view = (doc as Document & { defaultView?: Window | null }).defaultView;
  const styleOf = (element: Element): CSSStyleDeclaration | undefined => {
    try {
      if (view && typeof view.getComputedStyle === "function")
        return view.getComputedStyle(element);
      if (typeof getComputedStyle === "function") return getComputedStyle(element);
    } catch {
      return undefined;
    }
    return undefined;
  };
  const shown = (element: Element): boolean => {
    let node: Element | null = element;
    for (let depth = 0; node && depth < 8; depth++) {
      const style = styleOf(node);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      node = node.parentElement;
    }
    return true;
  };
  const visible = (selector: string): boolean => {
    let found: Element[] = [];
    try {
      found = [...doc.querySelectorAll(selector)];
    } catch {
      found = [];
    }
    return found.some(shown);
  };
  const dialog = visible('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
  const body = doc.body;
  const text = String((body as HTMLElement | null)?.innerText || body?.textContent || "")
    .replace(/\s+/g, " ")
    .trim();
  const loadingText =
    text.length > 0 &&
    text.length < 300 &&
    /\b(loading|please wait|fetching|one moment)\b/i.test(text);
  const loading =
    String(doc.readyState || "") === "loading" ||
    visible('[aria-busy="true"],[role="progressbar"],[class*=spinner i],[class*=skeleton i]') ||
    loadingText;
  return { loading, dialog };
}
