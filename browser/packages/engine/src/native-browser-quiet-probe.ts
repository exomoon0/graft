// The settle probe's page-side half, in its own module so native-browser-navigation stays
// under the source-size limit: probeOnce serializes this function into the tab's isolated
// world, where it keeps its observer state on the window and reports ready/idle/url/document/
// changes. It must stay self-contained (no imports, no closure): it runs from its own source.

export function domQuietProbe() {
  // Runs in the tab's own isolated world (or, on a page that has none, its own window). The
  // observer and its state never touch the page's globals in the normal case.
  // Graft's own layers (labels, annotations, the agent cursor) are not the page changing.
  const OVERLAY = "[data-v-7f3a2c1e],[data-v-7f3a2c1e]";
  const host = window as unknown as {
    __uxQuiet?: {
      last: number;
      scrollLast: number;
      changes: number;
      document: string;
      observer: MutationObserver;
    };
  };
  if (!host.__uxQuiet) {
    const state = {
      last: performance.now(),
      scrollLast: performance.now(),
      changes: 0,
      document: Math.random().toString(36),
      observer: undefined as unknown as MutationObserver,
    };
    const styles = new WeakMap<Node, number>();
    state.observer = new MutationObserver((records) => {
      const now = performance.now();
      for (const record of records) {
        if (ownOverlay(record)) continue;
        if (overlayNode(record)) continue;
        if (unchangedAttribute(record)) continue;
        if (record.attributeName === "style") {
          const previous = styles.get(record.target) ?? -Infinity;
          styles.set(record.target, now);
          if (now - previous < 200) continue;
        }
        state.last = now;
        state.changes++;
      }
    });
    state.observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
    });
    const changed = () => {
      state.last = performance.now();
      state.changes++;
    };
    document.addEventListener("input", changed, true);
    // Scroll is tracked apart from `changes`: a glide is movement the settle must wait out,
    // but it is not the page changing under the action (pageOutcome reads `changes`).
    document.addEventListener(
      "scroll",
      () => {
        state.scrollLast = performance.now();
      },
      true,
    );
    // A text field's change fires late, when focus leaves it: that is the earlier typing
    // committing, not the click that moved focus doing anything.
    document.addEventListener(
      "change",
      (event) => {
        if (event.target === document.activeElement || !blurCommit(event.target)) changed();
      },
      true,
    );
    host.__uxQuiet = state;
  }
  return {
    ready: document.readyState,
    idle: performance.now() - host.__uxQuiet.last,
    scrollIdle:
      host.__uxQuiet.scrollLast === undefined
        ? Number.POSITIVE_INFINITY
        : performance.now() - host.__uxQuiet.scrollLast,
    url: location.href,
    document: host.__uxQuiet.document,
    changes: host.__uxQuiet.changes,
  };
  function blurCommit(target: EventTarget | null) {
    return (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement &&
        !["checkbox", "radio", "file", "range", "color"].includes(target.type))
    );
  }
  function ownOverlay(record: MutationRecord) {
    return !!(record.target as Element).closest?.(OVERLAY) || stealthHost(record.target);
  }
  function overlayNode(record: MutationRecord) {
    for (const node of [...record.addedNodes, ...record.removedNodes]) {
      if (stealthHost(node)) return true;
      if (node instanceof Element && (node.matches(OVERLAY) || node.closest(OVERLAY))) return true;
    }
    return false;
  }
  // The cursor and its controls mount unmarked hosts (a page must not find them): an empty div
  // whose only attribute is a full-viewport, click-through, topmost style. Its content lives in a
  // closed shadow root, so to this world it has no children and no shadowRoot.
  function stealthHost(node: Node) {
    if (!(node instanceof HTMLDivElement)) return false;
    if (node.attributes.length !== 1 || node.childNodes.length || node.shadowRoot) return false;
    const style = node.style;
    return (
      style.position === "fixed" &&
      style.zIndex === "2147483647" &&
      style.pointerEvents === "none" &&
      ["top", "right", "bottom", "left"].every((side) => style.getPropertyValue(side) === "0px")
    );
  }
  function unchangedAttribute(record: MutationRecord) {
    return (
      !!record.attributeName &&
      record.oldValue === (record.target as Element).getAttribute(record.attributeName)
    );
  }
}
