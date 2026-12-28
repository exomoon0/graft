// Page-side helpers for an input target: what sits on top of the element, the point a real click
// must hit, and the fallback of activating the node in the DOM. They are passed to onNode, so they
// run in the page and must stay self-contained.

export interface PointerTarget {
  x: number;
  y: number;
  hit: boolean;
  /** Set when the target is only reachable through a DOM activation (hidden control). */
  activate?: boolean;
  /** What sits at the click point when it is not the target or its label. */
  blockedBy?: string;
}

// Names what sits on top of the target, so the agent acts in the open dialog or closes the
// overlay instead of retrying the covered control.
function coveringElement(this: HTMLElement): string {
  function ownKind(el: Element | null): "ask" | "control" | "overlay" | "cursor" | undefined {
    if (!el) return undefined;
    const marked = typeof el.closest === "function" ? el.closest("[data-v-7f3a2c1e]") : null;
    if (marked) {
      const value = marked.getAttribute?.("data-v-7f3a2c1e");
      if (value === "ask") return "ask";
      if (value === "control") return "control";
      return "overlay";
    }
    const style = (el as HTMLElement).style;
    if (style && style.position === "fixed" && style.pointerEvents === "none") {
      const z = Number(style.zIndex);
      if (Number.isFinite(z) && z >= 2147483640)
        return style.contain === "strict" ? "cursor" : "overlay";
    }
    return undefined;
  }
  function ownMessage(kind: "ask" | "control"): string {
    return kind === "ask"
      ? "covered by Graft's own hand-off ask card (Graft UI, not a page dialog): answer or skip the ask card, or wait for the hand-off to finish; page input cannot reach through it"
      : "covered by Graft's own control banner (Graft UI, not a page dialog): click Give back to agent or wait for control to end";
  }
  function hitAt(
    root: Document | ShadowRoot,
    x: number,
    y: number,
  ): { hit: Element | null; own?: "ask" | "control"; transparentFallback?: boolean } {
    const first = root.elementFromPoint(x, y);
    const kind = ownKind(first);
    if (!kind) return { hit: first };
    if (kind === "ask" || kind === "control") return { hit: first, own: kind };
    const doc = (root as Document).ownerDocument ?? (root as Document);
    const list =
      typeof (root as Document).elementsFromPoint === "function"
        ? (root as Document).elementsFromPoint(x, y)
        : typeof doc.elementsFromPoint === "function"
          ? doc.elementsFromPoint(x, y)
          : [];
    const next = Array.isArray(list) ? list.find((el) => !ownKind(el)) : undefined;
    return next ? { hit: next } : { hit: first, transparentFallback: true };
  }
  const box = this.getBoundingClientRect();
  const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1);
  const y = Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1);
  const root = this.getRootNode() as Document | ShadowRoot;
  const probe = hitAt(root, x, y);
  if (probe.transparentFallback) return "";
  if (probe.own) return ownMessage(probe.own);
  const hit = probe.hit;
  if (!hit) return "";
  const layer =
    hit.closest(
      "dialog,[role=dialog],[role=alertdialog],[role=listbox],[role=menu],[aria-modal]",
    ) ?? hit;
  const label = (el: Element) =>
    (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
  const role = layer.getAttribute("role") || layer.tagName.toLowerCase();
  const fields = [...layer.querySelectorAll("input,textarea,select,[role=combobox]")]
    .slice(0, 5)
    .map((el) => `"${label(el) || el.getAttribute("name") || "field"}"`);
  const name = label(layer);
  // A nameless transparent or viewport-sized layer (Medium's and Chess.com's `div ""`) is a
  // backdrop or loading screen; small opaque covers stay ordinary elements and fail fast.
  if (!name && !fields.length) {
    const style = getComputedStyle(layer);
    const clear =
      Number(style.opacity) < 0.05 ||
      /^(transparent|rgba\(0, 0, 0, 0\))$/.test(style.backgroundColor);
    const rect = layer.getBoundingClientRect();
    const backdrop = clear || (rect.width >= innerWidth * 0.6 && rect.height >= innerHeight * 0.6);
    if (backdrop) {
      return `covered by an unnamed ${clear ? "invisible " : ""}${role} layer (a backdrop or loading screen) that stayed for the whole step: press Escape (page.keyboard.press("Escape")) or bu.clear() to close it, or click with {force: true}`;
    }
  }
  const parts = [`covered by ${role} "${name}"`];
  if (fields.length) parts.push(`its fields: ${fields.join(", ")}`);
  parts.push("act inside it (bu.state() shows its ids) or close it first");
  return parts.join("; ");
}
// DOM-level activation for a target that cannot be hit-tested and has no reachable label.
function activateNode(this: HTMLElement): void {
  if (typeof this.click === "function") this.click();
  else this.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}
// Brings the target into view inside its nearest scrollable container (dialogs, panels, lists).
function scrollNearest(this: HTMLElement): void {
  this.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
}

function hitPoint(this: HTMLElement): PointerTarget {
  // Interactive triggers a text node can sit inside (a Radix/HeadlessUI combobox, menu or tab).
  const INTERACTIVE =
    "a[href],button,[role=button],[role=link],[role=combobox],[role=menuitem],[role=option],[role=treeitem],[role=tab],[role=checkbox],[role=switch],[role=radio],[aria-haspopup],[onclick]";
  // Self-contained (it is serialised into the page): the real target, the top element at a
  // point, and a row's best child are local helpers.
  function pointerTarget(element: HTMLElement): HTMLElement {
    const wrapper = element.matches(
      "mat-checkbox,mat-radio-button,mat-slide-toggle,[role=switch],[role=checkbox],[role=radio]",
    )
      ? (element.querySelector(
          "input[type=checkbox],input[type=radio],button[role=switch],[role=switch]",
        ) as HTMLElement | null)
      : null;
    if (wrapper && wrapper !== element) return wrapper;
    if (element.matches("li,[role=menuitem],[role=option],[role=treeitem],[role=tab]")) {
      const best = bestChild(element);
      if (best) return best;
    }
    const ownHandler =
      element.hasAttribute("onclick") ||
      typeof (element as HTMLElement).onclick === "function" ||
      Boolean(element.getAttribute("role")) ||
      element.tabIndex >= 0;
    const ancestor = ownHandler
      ? null
      : (element.parentElement?.closest(INTERACTIVE) as HTMLElement | null);
    return ancestor ?? element;
  }
  function bestChild(row: HTMLElement): HTMLElement | null {
    let best: HTMLElement | null = null;
    let area = 0;
    for (const child of row.querySelectorAll<HTMLElement>(
      "a[href],button,[role=button],[role=link]",
    )) {
      const rect = child.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) continue;
      if (getComputedStyle(child).visibility === "hidden") continue;
      const size = rect.width * rect.height;
      if (size > area) {
        best = child;
        area = size;
      }
    }
    return best;
  }
  function describeAt(hit: Element): string {
    // Name the layer that blocks the click, not the topmost pixel inside it: a dialog,
    // menu or listbox covering the point is the element to close or act inside.
    const layer =
      hit.closest(
        "dialog,[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[aria-modal]",
      ) ?? hit;
    const words = (
      layer.getAttribute("aria-label") ||
      layer.getAttribute("placeholder") ||
      (layer as HTMLElement).innerText ||
      layer.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const role = layer.getAttribute("role") || layer.tagName.toLowerCase();
    return words ? `${role} "${words}"` : role;
  }
  function ownKind(el: Element | null): "ask" | "control" | "overlay" | "cursor" | undefined {
    if (!el) return undefined;
    const marked = typeof el.closest === "function" ? el.closest("[data-v-7f3a2c1e]") : null;
    if (marked) {
      const value = marked.getAttribute?.("data-v-7f3a2c1e");
      if (value === "ask") return "ask";
      if (value === "control") return "control";
      return "overlay";
    }
    const style = (el as HTMLElement).style;
    if (style && style.position === "fixed" && style.pointerEvents === "none") {
      const z = Number(style.zIndex);
      if (Number.isFinite(z) && z >= 2147483640)
        return style.contain === "strict" ? "cursor" : "overlay";
    }
    return undefined;
  }
  function ownMessage(kind: "ask" | "control"): string {
    return kind === "ask"
      ? "Graft's own hand-off ask card (Graft UI, not a page dialog): answer or skip the ask card, or wait for the hand-off to finish; page input cannot reach through it"
      : "Graft's own control banner (Graft UI, not a page dialog): click Give back to agent or wait for control to end";
  }
  const target = pointerTarget(this);
  const box = target.getBoundingClientRect();
  const left = Math.max(0, box.left),
    top = Math.max(0, box.top);
  const right = Math.min(innerWidth, box.right),
    bottom = Math.min(innerHeight, box.bottom);
  const x = (left + right) / 2,
    y = (top + bottom) / 2;
  const root = target.getRootNode() as Document | ShadowRoot;
  let hit = root.elementFromPoint(x, y);
  const hitOwn = ownKind(hit);
  if (hitOwn === "ask" || hitOwn === "control")
    return { x, y, hit: false, blockedBy: ownMessage(hitOwn) };
  if (hitOwn === "cursor" || hitOwn === "overlay") {
    const doc = (root as Document).ownerDocument ?? (root as Document);
    const list =
      typeof (root as Document).elementsFromPoint === "function"
        ? (root as Document).elementsFromPoint(x, y)
        : typeof doc.elementsFromPoint === "function"
          ? doc.elementsFromPoint(x, y)
          : [];
    const next = Array.isArray(list) ? list.find((el) => !ownKind(el)) : undefined;
    if (next) hit = next;
    else return { x, y, hit: true };
  }
  const covered = right > left && bottom > top && !!hit;
  const direct = covered && (hit === target || target.contains(hit));
  // Coordinates stay in this frame; the engine adds each owner iframe's box when it sends Input
  // on the root session (frameElement is null inside a cross-origin frame).
  if (!covered || direct || !ancestorOf(hit, target)) return { x, y, hit: direct };
  const blockedBy = hit ? describeAt(hit) : undefined;
  // The target sits inside the element that is hit but cannot be hit itself (hidden or
  // pointer-events:none control): use its label if that is reachable, else activate it in the DOM.
  const label = labelOf(target);
  const lbox = label?.getBoundingClientRect();
  const lx = lbox ? lbox.left + lbox.width / 2 : 0,
    ly = lbox ? lbox.top + lbox.height / 2 : 0;
  const lhit =
    label && lbox && lbox.width > 0 && lbox.height > 0 ? root.elementFromPoint(lx, ly) : null;
  if (label && lhit && (lhit === label || label.contains(lhit))) return { x: lx, y: ly, hit: true };
  // The hit is a clickable trigger around this target (a text span inside a Radix/HeadlessUI
  // button): a real pointer sequence lands on it, so pointerdown listeners open the menu. DOM
  // activation (.click()) only fires click and leaves such triggers focused but closed.
  const hitControl =
    hit && typeof hit.closest === "function"
      ? (hit.closest(INTERACTIVE) as HTMLElement | null)
      : null;
  if (
    hitControl &&
    (hitControl === target || hitControl.contains(target) || target.contains(hitControl))
  )
    return { x, y, hit: true, ...(blockedBy ? { blockedBy } : {}) };
  return { x, y, hit: true, activate: true, ...(blockedBy ? { blockedBy } : {}) };
  function ancestorOf(other: Element | null, inside: Element): boolean {
    let node: Node | null = inside;
    while (node && other) {
      if (node === other) return true;
      const parent: Node | null = node.parentNode;
      node = parent instanceof ShadowRoot ? parent.host : parent;
    }
    return false;
  }
  function labelOf(inside: HTMLElement): HTMLElement | null {
    const labels = (inside as HTMLInputElement).labels;
    if (labels?.length) return labels[0] as HTMLElement;
    const wrapping = inside.closest("label");
    if (wrapping) return wrapping;
    const ref = inside.getAttribute("aria-labelledby")?.split(" ")[0];
    return ref ? (root.getElementById?.(ref) ?? null) : null;
  }
}

// Page-side: the point to click for an element in a frame. A target inside the element that is hit
// (hidden or pointer-events:none control) is clicked through its label, else activated in the DOM.
// aria-disabled is a hint; what covers the point is reported as data so the engine can name it.
function framePoint(this: HTMLElement): {
  x: number;
  y: number;
  activated?: boolean;
  disabled?: boolean;
  file?: boolean;
  blockedBy?: string;
  reason?: "moving" | "covered";
} {
  function pointerTarget(element: HTMLElement): HTMLElement {
    const wrapper = element.matches(
      "mat-checkbox,mat-radio-button,mat-slide-toggle,[role=switch],[role=checkbox],[role=radio]",
    )
      ? (element.querySelector(
          "input[type=checkbox],input[type=radio],button[role=switch],[role=switch]",
        ) as HTMLElement | null)
      : null;
    if (wrapper && wrapper !== element) return wrapper;
    if (element.matches("li,[role=menuitem],[role=option],[role=treeitem],[role=tab]")) {
      const best = bestChild(element);
      if (best) return best;
    }
    const ownHandler =
      element.hasAttribute("onclick") ||
      typeof (element as HTMLElement).onclick === "function" ||
      Boolean(element.getAttribute("role")) ||
      element.tabIndex >= 0;
    const ancestor = ownHandler
      ? null
      : (element.parentElement?.closest(
          "a[href],button,[role=button],[role=link],[role=combobox],[role=menuitem],[role=option],[role=treeitem],[role=tab],[role=checkbox],[role=switch],[role=radio],[aria-haspopup],[onclick]",
        ) as HTMLElement | null);
    return ancestor ?? element;
  }
  function bestChild(row: HTMLElement): HTMLElement | null {
    let best: HTMLElement | null = null;
    let area = 0;
    for (const child of row.querySelectorAll<HTMLElement>(
      "a[href],button,[role=button],[role=link]",
    )) {
      const rect = child.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) continue;
      if (getComputedStyle(child).visibility === "hidden") continue;
      const size = rect.width * rect.height;
      if (size > area) {
        best = child;
        area = size;
      }
    }
    return best;
  }
  function describeAt(hit: Element): string {
    const layer =
      hit.closest(
        "dialog,[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[aria-modal]",
      ) ?? hit;
    const words = (
      layer.getAttribute("aria-label") ||
      layer.getAttribute("placeholder") ||
      (layer as HTMLElement).innerText ||
      layer.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const role = layer.getAttribute("role") || layer.tagName.toLowerCase();
    return words ? `${role} "${words}"` : role;
  }
  if (this.matches('input[type="file"]')) return { x: 0, y: 0, file: true };
  const target = pointerTarget(this);
  target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const box = target.getBoundingClientRect();
  if (!box.width || !box.height || target.matches(":disabled"))
    return { x: 0, y: 0, disabled: true };
  function ownKind(el: Element | null): "ask" | "control" | "overlay" | "cursor" | undefined {
    if (!el) return undefined;
    const marked = typeof el.closest === "function" ? el.closest("[data-v-7f3a2c1e]") : null;
    if (marked) {
      const value = marked.getAttribute?.("data-v-7f3a2c1e");
      if (value === "ask") return "ask";
      if (value === "control") return "control";
      return "overlay";
    }
    const style = (el as HTMLElement).style;
    if (style && style.position === "fixed" && style.pointerEvents === "none") {
      const z = Number(style.zIndex);
      if (Number.isFinite(z) && z >= 2147483640)
        return style.contain === "strict" ? "cursor" : "overlay";
    }
    return undefined;
  }
  function ownMessage(kind: "ask" | "control"): string {
    return kind === "ask"
      ? "Graft's own hand-off ask card (Graft UI, not a page dialog): answer or skip the ask card, or wait for the hand-off to finish; page input cannot reach through it"
      : "Graft's own control banner (Graft UI, not a page dialog): click Give back to agent or wait for control to end";
  }
  const at = (x: number, y: number) => {
    let hit = target.ownerDocument.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const next = hit.shadowRoot.elementFromPoint(x, y);
      if (!next || next === hit) break;
      hit = next;
    }
    return hit;
  };
  const x = box.left + box.width / 2,
    y = box.top + box.height / 2;
  let hit = at(x, y);
  const hitOwn = ownKind(hit);
  if (hitOwn === "ask" || hitOwn === "control")
    return { x, y, reason: "covered", blockedBy: ownMessage(hitOwn) };
  if (hitOwn === "cursor" || hitOwn === "overlay") {
    const doc = target.ownerDocument;
    const list = typeof doc.elementsFromPoint === "function" ? doc.elementsFromPoint(x, y) : [];
    const next = Array.isArray(list) ? list.find((el) => !ownKind(el)) : undefined;
    if (next) hit = next;
    else return { x, y };
  }
  if (hit === target || (hit && target.contains(hit))) return { x, y };
  let ancestor = false;
  for (let node: Node | null = target; node && hit; node = node.parentNode)
    if (node === hit) ancestor = true;
  if (!ancestor) return { x, y, reason: "covered", ...(hit ? { blockedBy: describeAt(hit) } : {}) };
  const label =
    (target as unknown as HTMLInputElement).labels?.[0] ?? target.closest("label") ?? undefined;
  const lbox = label?.getBoundingClientRect();
  if (label && lbox && lbox.width && lbox.height) {
    const lx = lbox.left + lbox.width / 2,
      ly = lbox.top + lbox.height / 2;
    const lhit = at(lx, ly);
    if (lhit && (lhit === label || label.contains(lhit))) return { x: lx, y: ly };
  }
  target.click();
  return { x, y, activated: true };
}

/** A `javascript:` link's code, when this element (or an ancestor link) is one. */
function javascriptHref(this: HTMLElement): string | null {
  const anchor = this.closest("a[href]") as HTMLAnchorElement | null;
  const href = anchor?.getAttribute("href") ?? null;
  return href && /^javascript:/i.test(href.trim()) ? href : null;
}

export { coveringElement, activateNode, scrollNearest, hitPoint, framePoint, javascriptHref };
