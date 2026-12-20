// Visible text and non-semantic clickables share one evaluate. Clickables are capped and
// timed so a huge page cannot stall the snapshot; the accessibility tree still comes back.
// Graft's own overlays are excluded without relying on an attribute: they are the engine's
// full-viewport fixed layers and anything marked on the element object with the own-node Symbol.
import { isContextGone, withContextRetry } from "../cdp/context-retry.js";
import { send } from "../cdp/send.js";
import {
  CLICKABLE_CAP,
  CLICKABLE_MS,
  type ClickableHit,
  type PageScan,
  type ResolvedClickable,
} from "./types.js";
import { pageStateFlags } from "./page-state.js";
import {
  clearRootTextCache,
  createRootTextCache,
  rootInnerText,
  rootOwnText,
  rootTextContent,
  type RootTextCache,
} from "./root-text-cache.js";

const SCAN = { clickables: true, cap: CLICKABLE_CAP, ms: CLICKABLE_MS, nodeLimit: 4000 };

export function emptyScan(): PageScan {
  return { text: "", clickables: [], offscreen: [], loading: false, dialog: false };
}

export async function readPageScan(debuggee: chrome.debugger.Debuggee): Promise<PageScan> {
  // A page that navigates between making the scan's world and running in it drops the world:
  // make another (twice at most), then fall back to the page's own world.
  const isolated = await withContextRetry(async () => {
    const contextId = await observeContext(debuggee);
    return contextId === undefined ? undefined : await evaluateScan(debuggee, contextId, true);
  }).catch(() => undefined);
  if (isolated) return isolated;
  return (await evaluateScan(debuggee)) ?? emptyScan();
}

export async function resolveClickables(
  debuggee: chrome.debugger.Debuggee,
  hits: readonly ClickableHit[],
): Promise<ResolvedClickable[]> {
  if (!hits.length) return [];
  const ids = await backendIdsFor(
    debuggee,
    hits.map((hit) => hit.selector),
  );
  const resolved: ResolvedClickable[] = [];
  const used = new Set<number>();
  for (let index = 0; index < hits.length && resolved.length < CLICKABLE_CAP; index++) {
    const id = ids[index];
    const hit = hits[index];
    if (id === undefined || !hit || used.has(id)) continue;
    used.add(id);
    resolved.push({
      backendNodeId: id,
      text: hit.text.slice(0, 80),
      ...(hit.offscreen ? { offscreen: true } : {}),
      ...(hit.kind ? { kind: hit.kind } : {}),
    });
  }
  return resolved;
}

async function observeContext(debuggee: chrome.debugger.Debuggee): Promise<number | undefined> {
  const frames = (await send(debuggee, "Page.getFrameTree", undefined, {
    label: "observeContext",
  }).catch(() => undefined)) as { frameTree?: { frame?: { id?: string } } } | undefined;
  const frameId = frames?.frameTree?.frame?.id;
  if (!frameId) return undefined;
  const created = (await send(
    debuggee,
    "Page.createIsolatedWorld",
    { frameId, worldName: "" },
    { label: "observeContext" },
  ).catch(() => undefined)) as { executionContextId?: number } | undefined;
  return created?.executionContextId;
}

async function evaluateScan(
  debuggee: chrome.debugger.Debuggee,
  contextId?: number,
  retryable = false,
): Promise<PageScan | undefined> {
  const result = (await send(
    debuggee,
    "Runtime.evaluate",
    {
      expression: scanExpression(),
      returnByValue: true,
      ...(contextId !== undefined ? { contextId } : {}),
    },
    { label: "evaluateScan", ms: 5_000 },
  ).catch((error: unknown) => {
    // The caller makes a new world and tries again; any other failure is just an empty scan.
    if (retryable && isContextGone(error)) throw error;
    return undefined;
  })) as { result?: { value?: unknown } } | undefined;
  return result ? asScan(result.result?.value) : undefined;
}

function scanExpression(): string {
  const text = `(${collectVisibleText.toString()})(__rootTextCache)`;
  const extra = `(${collectClickables.toString()})(${JSON.stringify(SCAN)}, __rootTextCache)`;
  const helpers = [
    createRootTextCache,
    clearRootTextCache,
    rootOwnText,
    rootInnerText,
    rootTextContent,
    pushRoot,
    textRegion,
    visibleLine,
    scanRoot,
    noteOffscreen,
    clickableOf,
    clickableText,
    accessibleName,
    pseudoText,
    ownsText,
    canvasLabel,
    ownOverlayHost,
    ownMarked,
    pageStateFlags,
    armed,
    isScrollable,
    outsideViewport,
    rendered,
    clippedAway,
    axRole,
    cssPath,
    stepOf,
  ]
    .map((fn) => fn.toString())
    .join("\n");
  return `(() => {\n${helpers}\nvar OWN_MARKER = Symbol.for('graft.own.node');\nlet text = ""; let extra = { clickables: [], offscreen: [] }; let state = { loading: false, dialog: false };\nvar __rootTextCache = createRootTextCache();\ntry {\ntry { text = ${text}; } catch (e) {}\ntry { extra = ${extra}; } catch (e) {}\ntry { state = pageStateFlags(document); } catch (e) {}\nreturn { text: text, clickables: extra.clickables || [], offscreen: extra.offscreen || [], loading: state.loading === true, dialog: state.dialog === true };\n} finally { clearRootTextCache(__rootTextCache); }\n})()`;
}

function asScan(value: unknown): PageScan {
  if (!value || typeof value !== "object") return emptyScan();
  const record = value as Record<string, unknown>;
  return {
    text: typeof record.text === "string" ? record.text.slice(0, 20000) : "",
    clickables: Array.isArray(record.clickables)
      ? record.clickables.slice(0, CLICKABLE_CAP).flatMap(asHit)
      : [],
    offscreen: Array.isArray(record.offscreen)
      ? record.offscreen.filter((item): item is string => typeof item === "string").slice(0, 80)
      : [],
    loading: record.loading === true,
    dialog: record.dialog === true,
  };
}

function asHit(value: unknown): ClickableHit[] {
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  if (typeof record.text !== "string" || typeof record.selector !== "string") return [];
  const text = record.text.replace(/\s+/g, " ").trim().slice(0, 80);
  const selector = record.selector.slice(0, 300);
  if (!text || !selector) return [];
  const kind =
    record.kind === "scrollable" || record.kind === "canvas"
      ? (record.kind as "scrollable" | "canvas")
      : undefined;
  return [{ text, selector, offscreen: record.offscreen === true, ...(kind ? { kind } : {}) }];
}

async function backendIdsFor(
  debuggee: chrome.debugger.Debuggee,
  selectors: readonly string[],
): Promise<(number | undefined)[]> {
  const group = `graft-click-${crypto.randomUUID()}`;
  const ids: (number | undefined)[] = new Array(selectors.length);
  try {
    const objectId = await selectorArray(debuggee, selectors, group);
    if (!objectId) return ids;
    await describeArray(debuggee, objectId, ids);
    return ids;
  } finally {
    await send(
      debuggee,
      "Runtime.releaseObjectGroup",
      { objectGroup: group },
      { label: "backendIdsFor" },
    ).catch(() => undefined);
  }
}

async function selectorArray(
  debuggee: chrome.debugger.Debuggee,
  selectors: readonly string[],
  group: string,
): Promise<string | undefined> {
  const evaluated = (await send(
    debuggee,
    "Runtime.evaluate",
    {
      expression: `(${pickSelectors.toString()})(${JSON.stringify(selectors)})`,
      objectGroup: group,
    },
    { label: "selectorArray", ms: 5_000 },
  )) as { result?: { objectId?: string }; exceptionDetails?: unknown };
  if (evaluated.exceptionDetails) return undefined;
  return evaluated.result?.objectId;
}

async function describeArray(
  debuggee: chrome.debugger.Debuggee,
  objectId: string,
  ids: (number | undefined)[],
): Promise<void> {
  const properties = (await send(
    debuggee,
    "Runtime.getProperties",
    { objectId, ownProperties: true },
    { label: "describeArray" },
  )) as { result?: { name: string; value?: { objectId?: string } }[] };
  // One round trip for all of them: sequential describes cost a CDP hop per clickable.
  await Promise.all(
    (properties.result ?? []).map(async (property) => {
      if (!/^\d+$/.test(property.name) || !property.value?.objectId) return;
      const described = (await send(
        debuggee,
        "DOM.describeNode",
        { objectId: property.value.objectId },
        { label: "describeArray" },
      ).catch(() => ({}))) as { node?: { backendNodeId?: number } };
      if (described.node?.backendNodeId !== undefined)
        ids[Number(property.name)] = described.node.backendNodeId;
    }),
  );
}

function pickSelectors(selectors: string[]): (Element | null)[] {
  return selectors.map((selector) => {
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  });
}

function collectVisibleText(cache?: RootTextCache): string {
  const roots: (Document | ShadowRoot)[] = [document];
  const lines: { text: string; region: number }[] = [];
  const visible = new WeakMap<Element, boolean>();
  const pseudoChecked = new WeakSet<Element>();
  let pseudoBudget = 400;
  let length = 0;
  for (let index = 0; index < roots.length && length < 20000; index++) {
    const root = roots[index];
    if (!root) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && length < 20000; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const element = node as Element;
        pushRoot(element, roots);
        // An icon, a separator or a heading whose only words come from CSS ::before/::after.
        if (
          pseudoBudget > 0 &&
          !pseudoChecked.has(element) &&
          !rootTextContent(element, cache).trim()
        ) {
          pseudoChecked.add(element);
          const pseudo = pseudoText(element, cache);
          if (pseudo) {
            pseudoBudget -= 1;
            lines.push({ text: pseudo, region: textRegion(element.parentElement) });
            length += pseudo.length + 1;
          }
        }
        continue;
      }
      const text = visibleLine(node, visible);
      if (text) {
        lines.push({ text, region: textRegion(node.parentElement) });
        length += text.length + 1;
      }
    }
  }
  return lines
    .map((line, index) => ({ ...line, index }))
    .sort((a, b) => a.region - b.region || a.index - b.index)
    .map((line) => line.text)
    .join("\n")
    .slice(0, 20000);
}

/** Open shadow roots and same-process frames join the one walk: light and shadow read as one page. */
function pushRoot(element: Element, roots: (Document | ShadowRoot)[]): void {
  if (element.shadowRoot) roots.push(element.shadowRoot);
  if (element instanceof HTMLIFrameElement && element.contentDocument)
    roots.push(element.contentDocument);
}

function textRegion(element: Element | null): number {
  // Main content behind an open dialog (inert or aria-hidden) is not ranked first.
  if (element?.closest("main,[role=main]") && !element.closest('[inert],[aria-hidden="true"]'))
    return 0;
  if (element?.closest("footer,[role=contentinfo]")) return 3;
  if (element?.closest("header,nav,aside,[role=banner],[role=navigation],[role=complementary]"))
    return 2;
  return 1;
}

function visibleLine(node: Node, visible: WeakMap<Element, boolean>): string {
  let element = node.parentElement;
  const text = node.textContent?.replace(/\s+/g, " ").trim();
  if (!element || !text || element.closest("script,style,noscript")) return "";
  while (element.parentElement && getComputedStyle(element).display === "contents")
    element = element.parentElement;
  if (ownOverlayHost(element) || ownMarked(element)) return "";
  if (!visible.has(element)) visible.set(element, rendered(element));
  return visible.get(element) ? text : "";
}

/**
 * True when the element paints: a box, or (display:contents / a wrapper whose children paint)
 * a visible child. A zero-size leaf is checked against every clipping ancestor, so a box with no
 * area inside `overflow:hidden|clip` is not read as page text.
 */
function rendered(element: Element): boolean {
  const style = getComputedStyle(element);
  if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) < 0.05)
    return false;
  const box = element.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) return true;
  if (
    [...element.children].some((child) => {
      const rect = child.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    })
  )
    return true;
  return !clippedAway(element);
}

/** A zero-area box whose point falls outside a scrolling/clipping ancestor paints nothing. */
function clippedAway(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  let node: Element | null = element.parentElement;
  for (let depth = 0; node && depth < 24; depth++, node = node.parentElement) {
    const style = getComputedStyle(node);
    if (!/hidden|clip/.test(style.overflow + style.overflowX + style.overflowY)) continue;
    const clip = node.getBoundingClientRect();
    if (clip.width <= 0 || clip.height <= 0) return true;
    if (x < clip.left || x > clip.right || y < clip.top || y > clip.bottom) return true;
  }
  return false;
}

function collectClickables(
  options: {
    clickables: boolean;
    cap: number;
    ms: number;
    nodeLimit: number;
  },
  cache?: RootTextCache,
): {
  clickables: { text: string; selector: string; offscreen: boolean; kind?: string }[];
  offscreen: string[];
} {
  const clickables: { text: string; selector: string; offscreen: boolean; kind?: string }[] = [];
  const offscreen: string[] = [];
  if (!options.clickables || document.getElementsByTagName("*").length > options.nodeLimit) {
    return { clickables, offscreen };
  }
  const started = Date.now();
  const taken: Element[] = [];
  const roots: ParentNode[] = [document];
  for (let index = 0; index < roots.length && Date.now() - started <= options.ms; index++) {
    scanRoot(roots[index], roots, options, started, taken, clickables, offscreen, cache);
  }
  return { clickables, offscreen: offscreen.slice(0, 80) };
}

function scanRoot(
  root: ParentNode | undefined,
  roots: ParentNode[],
  options: { cap: number; ms: number },
  started: number,
  taken: Element[],
  clickables: { text: string; selector: string; offscreen: boolean; kind?: string }[],
  offscreen: string[],
  cache?: RootTextCache,
): void {
  if (!root) return;
  for (const el of root.querySelectorAll("*")) {
    if (Date.now() - started > options.ms || clickables.length >= options.cap) return;
    if (el.shadowRoot) roots.push(el.shadowRoot);
    noteOffscreen(el, offscreen, cache);
    const hit = clickableOf(el, taken, cache);
    if (hit) clickables.push(hit);
  }
}

function noteOffscreen(el: Element, offscreen: string[], cache?: RootTextCache): void {
  if (offscreen.length >= 80) return;
  const role = axRole(el);
  const name = accessibleName(el, cache).slice(0, 80);
  if (!role || !name || !outsideViewport(el)) return;
  offscreen.push(`${role}|${name}`);
}

function clickableOf(
  el: Element,
  taken: Element[],
  cache?: RootTextCache,
): { text: string; selector: string; offscreen: boolean; kind?: string } | null {
  if (taken.some((node) => node.contains(el))) return null;
  // A scrolling panel and a canvas are actable like a control even without a role.
  if (isScrollable(el) || el.tagName === "CANVAS") {
    if (!rendered(el) || ownOverlayHost(el) || ownMarked(el)) return null;
    if (!outsideViewport(el) && !armed(el) && el.tagName !== "CANVAS") return null;
    const text =
      clickableText(el, cache) || (el.tagName === "CANVAS" ? canvasLabel(el) : "scrolling panel");
    if (!text) return null;
    taken.push(el);
    return {
      text,
      selector: cssPath(el),
      offscreen: outsideViewport(el),
      kind: el.tagName === "CANVAS" ? "canvas" : "scrollable",
    };
  }
  if (!armed(el)) return null;
  const text = clickableText(el, cache);
  if (!text) return null;
  taken.push(el);
  return { text, selector: cssPath(el), offscreen: outsideViewport(el) };
}

/** What a person reads on a control: its label, its contents, then any CSS pseudo text. */
function clickableText(el: Element, cache?: RootTextCache): string {
  const own = (el.getAttribute("aria-label") || rootInnerText(el, cache))
    .replace(/\s+/g, " ")
    .trim();
  if (own) return own.slice(0, 80);
  return accessibleName(el, cache).slice(0, 80);
}

/** A canvas has no words of its own: its box is what the agent needs to aim at. */
function canvasLabel(el: Element): string {
  const box = el.getBoundingClientRect();
  return `canvas ${Math.round(box.width)}x${Math.round(box.height)}`;
}

/**
 * The accessible name, as far as a scan can tell: aria-labelledby (following aria-owns too),
 * aria-label, the element's own text, text pulled in by aria-owns, and CSS ::before/::after.
 */
function accessibleName(el: Element, cache?: RootTextCache): string {
  const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
  const named = ids
    .map((id) => el.ownerDocument.getElementById(id))
    .filter((target): target is HTMLElement => Boolean(target))
    .map((target) => rootOwnText(target, cache))
    .join(" ");
  const owned = ownsText(el, cache);
  const own = el.getAttribute("aria-label") || named || rootOwnText(el, cache);
  const pseudo = pseudoText(el, cache);
  return [own, owned, pseudo]
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 200);
}

/** aria-owns adds elements elsewhere in the document to this control's name. */
function ownsText(el: Element, cache?: RootTextCache): string {
  const owned = (el.getAttribute("aria-owns") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => el.ownerDocument.getElementById(id))
    .filter((target): target is HTMLElement => Boolean(target))
    .map((target) => rootOwnText(target, cache));
  return owned.join(" ");
}

/** Text a control draws with ::before/::after (an icon font, a toggle's "On"/"Off"). */
function pseudoText(el: Element, cache?: RootTextCache): string {
  if (cache) {
    const known = cache.pseudo.get(el);
    if (known !== undefined) return known;
  }
  const parts: string[] = [];
  for (const pseudo of ["::before", "::after"] as const) {
    let content = "";
    try {
      content = getComputedStyle(el, pseudo).content ?? "";
    } catch {
      content = "";
    }
    const quoted = /^["'](.*)["']$/.exec(content.trim());
    if (quoted && quoted[1] && quoted[1] !== "none") parts.push(quoted[1]);
  }
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  if (cache) cache.pseudo.set(el, text);
  return text;
}

/**
 * Graft's own full-viewport fixed layer: pointer-events off and above every page element. New
 * overlays carry no attribute at all; the extension's cursor host is still found the same way.
 */
function ownOverlayHost(el: Element): boolean {
  const node = el as HTMLElement;
  const style = node.style;
  if (!style) return false;
  if (style.position === "fixed" && style.pointerEvents === "none") {
    const z = Number(style.zIndex);
    if (Number.isFinite(z) && z >= 2147483640) return true;
  }
  return false;
}

/** The element object carries the engine's own-node Symbol (never written to the DOM). */
function ownMarked(el: Element): boolean {
  return Boolean((el as unknown as Record<symbol, unknown>)[Symbol.for("graft.own.node")]);
}

function armed(el: Element): boolean {
  const selector =
    "a,button,input,select,textarea,summary,[role='button'],[role='link'],[role='textbox'],[role='checkbox'],[role='radio'],[role='switch'],[role='tab'],[role='menuitem'],[role='combobox']";
  if (el.tagName === "BODY" || el.tagName === "HTML") return false;
  if (ownOverlayHost(el) || ownMarked(el)) return false;
  if (el.matches(selector) || el.parentElement?.closest(selector)) return false;
  const style = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  if (box.width < 8 || box.height < 8) return false;
  if (box.width > innerWidth * 0.9 && box.height > innerHeight * 0.5) return false;
  const handler = (el as HTMLElement).onclick;
  if (typeof handler === "function" || el.hasAttribute("onclick")) return true;
  if (style.cursor !== "pointer") return false;
  // A card with cursor:pointer hands that to every child; only the outermost one is the action.
  return el.parentElement ? getComputedStyle(el.parentElement).cursor !== "pointer" : true;
}

/** A panel that scrolls on its own: its content changes when it is scrolled, so it is actable. */
function isScrollable(el: Element): boolean {
  const style = getComputedStyle(el);
  if (!/auto|scroll|overlay/.test(style.overflow + style.overflowX + style.overflowY)) return false;
  const box = el.getBoundingClientRect();
  if (box.width < 24 || box.height < 24) return false;
  return el.scrollHeight > box.height + 4 || el.scrollWidth > box.width + 4;
}

function outsideViewport(el: Element): boolean {
  const box = el.getBoundingClientRect();
  return (
    box.width > 0 &&
    (box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth)
  );
}

function axRole(el: Element): string {
  const role = el.getAttribute("role");
  if (role) return role.toLowerCase();
  if (el.tagName === "A") return "link";
  if (el.tagName === "BUTTON") return "button";
  if (el.tagName === "SELECT") return "combobox";
  if (el.tagName === "TEXTAREA") return "textbox";
  if (el.tagName === "CANVAS") return "canvas";
  if (el.tagName !== "INPUT") return "";
  const type = el instanceof HTMLInputElement ? el.type : "";
  if (type === "checkbox") return "checkbox";
  if (type === "radio") return "radio";
  return "textbox";
}

function cssPath(el: Element): string {
  if (el.id && /^[A-Za-z][\w:-]*$/.test(el.id)) return `#${CSS.escape(el.id)}`;
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && parts.length < 5) {
    parts.unshift(stepOf(node));
    node = node.parentElement;
  }
  return parts.join(" > ");
}

function stepOf(node: Element): string {
  const tag = node.tagName.toLowerCase();
  const siblings = node.parentElement
    ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName)
    : [];
  if (siblings.length < 2) return tag;
  return `${tag}:nth-of-type(${siblings.indexOf(node) + 1})`;
}
