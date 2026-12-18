// Closed shadow roots and chrome-extension:// iframes are invisible to page JavaScript:
// querySelector, Element.shadowRoot and document.elementFromPoint only see the host or the
// iframe, never the menu inside. A password manager's autofill list is exactly one of those.
//
// Everything here therefore runs on the DevTools protocol: DOM.getDocument({depth:-1,
// pierce:true}) gives every node under a closed shadow root a real backendNodeId,
// Target.setAutoAttach + Target.attachToTarget make an extension frame a session of its own,
// DOM.getBoxModel gives geometry, and Input.dispatchMouseEvent at the root-viewport point is
// the click a person's mouse would send. No page-side finder is involved, so shadow boundaries
// do not matter and the page underneath is never clicked by accident (a hit test confirms the
// overlay is what sits at the point before anything is sent).
//
// This file is the pure half (parsing, matching, detection, eviction planning); the protocol
// half lives in native-browser-extension-overlay.ts and is unit-tested with a fake transport.

export interface OverlayFrame {
  sessionId?: string;
  targetId?: string;
  frameId: string;
  url: string;
  extension: boolean;
  /** The frame that owns this one (for an extension iframe: the page's iframe element). */
  parentFrameId?: string;
}

export interface OverlayNode {
  backendNodeId: number;
  frameId: string;
  frameUrl: string;
  extension: boolean;
  /** The node is under a shadow root declared closed. */
  closedShadow: boolean;
  /** The node is in the document of a chrome-extension:// frame. */
  inExtension: boolean;
  tag: string;
  attrs: Record<string, string>;
  depth: number;
  order: number;
  /** Backend ids from the innermost host to the document, in this node's own document. */
  ancestors: number[];
  /** The host element of the innermost closed shadow root this node sits under. */
  closedShadowHost?: number;
  text?: string;
  /** The CDP session the backend id belongs to (undefined for the tab's root session). */
  sessionId?: string;
}

export interface CdpNode {
  nodeType?: number;
  nodeName?: string;
  localName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
  shadowRootType?: string;
  contentDocument?: CdpNode;
  frameId?: string;
  documentURL?: string;
}

export interface OverlayTargetSpec {
  selector?: unknown;
  label?: unknown;
  text?: unknown;
  index?: unknown;
  exact?: unknown;
}

export interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayTarget {
  node: OverlayNode;
  box: OverlayBox;
}

export type OverlayFailure =
  | "NO_OVERLAY_PRESENT"
  | "TARGET_NOT_FOUND"
  | "NOT_VISIBLE"
  | "PAGE_UNDERNEATH"
  | "EXTENSION_FRAME_BLOCKED"
  | "STALE_TARGET";

export interface ClickOverlayResult {
  clicked: boolean;
  reason?: OverlayFailure;
  detail?: string;
  target?: {
    tag: string;
    role?: string;
    id?: string;
    text?: string;
    index?: number;
    backendNodeId: number;
  };
  coordinates?: { x: number; y: number };
  frame?: { url: string; frameId: string; extension: boolean; sessionId?: string };
  overlay?: { type: "closed-shadow" | "extension-frame"; provider?: string };
  framesScanned: number;
  closedShadowRoots: number;
  extensionFrames: number;
}

export interface OverlayDetection {
  present: boolean;
  type?: "closed-shadow" | "extension-frame";
  provider?: string;
  frame?: { url: string; frameId: string; extension: boolean; sessionId?: string };
  element?: {
    tag: string;
    role?: string;
    id?: string;
    text?: string;
    backendNodeId: number;
  };
  box?: OverlayBox;
  /** Visible overlay-ish nodes found, even when none is anchored to a field. */
  candidates?: number;
  /** A few region nodes, so an honest "nothing matched" can say what was there. */
  sample?: {
    tag: string;
    role?: string;
    closedShadow: boolean;
    extension: boolean;
    text?: string;
  }[];
}

export interface EvictionStep {
  step: "escape" | "blur" | "remove";
  ok: boolean;
  overlayStillPresent: boolean;
  detail?: string;
}

export interface EvictionResult {
  detected: OverlayDetection;
  evicted: boolean;
  steps: EvictionStep[];
  remaining?: OverlayDetection;
}

/** One command on a session (`undefined` is the tab's own root session). */
export interface CdpPort {
  send<T>(sessionId: string | undefined, method: string, params?: object): Promise<T>;
}

/** Root-viewport coordinates for a point inside a frame. */
export type RootPoint = (
  frameId: string,
  sessionId: string | undefined,
  point: { x: number; y: number },
) => Promise<{ x: number; y: number }>;

export interface OverlayRuntime {
  port: CdpPort;
  rootPoint: RootPoint;
  /** Sends the real mouse press/release at root-viewport coordinates. */
  click: (point: { x: number; y: number }) => Promise<void>;
  /** Escape key on the tab's root session. */
  escape: () => Promise<void>;
  /** Focus the page's body (a protocol-level blur, no page click). */
  blur: () => Promise<void>;
}

export const EXTENSION_URL = /^chrome-extension:\/\//i;
const AUTOFILL_WORDS =
  /autofill|auto-?fill|password|credential|passkey|suggest|save (this )?login|proton|1password|bitwarden|dashlane|lastpass|keeper|roboform/i;
const OVERLAY_ROLES = new Set([
  "menu",
  "menubar",
  "listbox",
  "option",
  "menuItem",
  "menuitem",
  "dialog",
  "alertdialog",
  "tooltip",
  "listitem",
  "button",
]);
const INTERACTIVE_TAGS = new Set(["button", "a", "input", "option", "li", "summary"]);
const CHOICE_ROLES = new Set([
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "button",
  "tab",
  "radio",
  "checkbox",
  "listitem",
  "link",
]);

export function parseAttributes(attributes: string[] | undefined): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (let index = 0; index + 1 < (attributes?.length ?? 0); index += 2) {
    const name = attributes?.[index];
    const value = attributes?.[index + 1];
    if (name !== undefined) attrs[name] = value ?? "";
  }
  return attrs;
}

interface WalkFrame {
  frameId: string;
  url: string;
  extension: boolean;
}

/**
 * Every element in a pierced DOM document, closed shadow roots included. Same-process child
 * frames come in through `contentDocument`; a nested document starts its own ancestor chain
 * (its hit test is the owning iframe, not a node under the same document).
 */
export function flattenPiercedDocument(
  root: CdpNode,
  frame: WalkFrame,
  startOrder = 0,
): OverlayNode[] {
  const nodes: OverlayNode[] = [];
  let order = startOrder;
  const walk = (
    node: CdpNode,
    current: WalkFrame,
    depth: number,
    closedShadow: boolean,
    ancestors: number[],
    closedShadowHost: number | undefined,
  ): void => {
    const tag = (node.localName || node.nodeName || "").toLowerCase();
    const element = node.nodeType === 1 && typeof node.backendNodeId === "number";
    if (element && node.backendNodeId !== undefined) {
      nodes.push({
        backendNodeId: node.backendNodeId,
        frameId: current.frameId,
        frameUrl: current.url,
        extension: current.extension,
        closedShadow,
        inExtension: current.extension,
        tag,
        attrs: parseAttributes(node.attributes),
        depth,
        order: order++,
        ancestors,
        ...(closedShadowHost !== undefined ? { closedShadowHost } : {}),
      });
    }
    const nextAncestors =
      element && node.backendNodeId !== undefined ? [...ancestors, node.backendNodeId] : ancestors;
    for (const child of node.children ?? [])
      walk(child, current, depth + 1, closedShadow, nextAncestors, closedShadowHost);
    for (const shadow of node.shadowRoots ?? []) {
      const closed = closedShadow || shadow.shadowRootType === "closed";
      const host =
        shadow.shadowRootType === "closed" && node.backendNodeId !== undefined
          ? node.backendNodeId
          : closedShadowHost;
      walk(shadow, current, depth + 1, closed, nextAncestors, host);
    }
    if (node.contentDocument) {
      const url = node.contentDocument.documentURL || current.url;
      walk(
        node.contentDocument,
        {
          frameId: node.contentDocument.frameId || current.frameId,
          url,
          extension: EXTENSION_URL.test(url),
        },
        depth + 1,
        false,
        [],
        undefined,
      );
    }
  };
  walk(root, frame, 0, false, [], undefined);
  return nodes;
}

/** Text of an element from its outer HTML, plus its own label-ish attributes. */
export function elementText(node: OverlayNode, outerHtml = ""): string {
  const own = [
    node.attrs["aria-label"],
    node.attrs.title,
    node.attrs.placeholder,
    node.attrs.value,
    node.attrs["data-testid"],
  ]
    .filter((value): value is string => Boolean(value && value.trim()))
    .join(" ");
  const body = outerHtml
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
  const joined = body && own && body.includes(own) ? body : [own, body].filter(Boolean).join(" ");
  return joined.trim();
}

/**
 * Matches the compound CSS selectors this surface accepts (`tag`, `#id`, `.class`,
 * `[attr]`, `[attr=value]`, `[attr*=value]`, `[attr^=value]`, `[attr$=value]`; comma-separated).
 * A full CSS engine cannot reach a closed shadow tree, so the nodes are matched instead.
 */
export function matchesSelector(node: OverlayNode, selector: string): boolean {
  return selector.split(",").some((part) => matchCompound(node, part.trim()));
}

function matchCompound(node: OverlayNode, compound: string): boolean {
  if (!compound) return false;
  const tokens = compound.match(/(^[a-zA-Z][\w-]*)|(#[\w-]+)|(\.[\w-]+)|(\[[^\]]+\])/g) ?? [];
  if (!tokens.length) return false;
  for (const token of tokens) {
    if (token.startsWith("#")) {
      if (node.attrs.id !== token.slice(1)) return false;
    } else if (token.startsWith(".")) {
      const classes = (node.attrs.class ?? "").split(/\s+/);
      if (!classes.includes(token.slice(1))) return false;
    } else if (token.startsWith("[")) {
      if (!matchAttribute(node.attrs, token.slice(1, -1))) return false;
    } else if (node.tag !== token.toLowerCase()) return false;
  }
  return true;
}

function matchAttribute(attrs: Record<string, string>, expression: string): boolean {
  const found = /^([\w:-]+)(?:([*^$]?)=["']?(.*?)["']?)?$/.exec(expression);
  if (!found) return false;
  const [, name, operator, wanted = ""] = found;
  if (name === undefined) return false;
  if (!(name in attrs)) return false;
  if (!operator) return true;
  const value = attrs[name] ?? "";
  if (operator === "*=") return value.includes(wanted);
  if (operator === "^=") return value.startsWith(wanted);
  if (operator === "$=") return value.endsWith(wanted);
  return value === wanted;
}

export function wantedText(spec: OverlayTargetSpec): string | undefined {
  const raw = spec.text ?? spec.label;
  return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : undefined;
}

function textScore(node: OverlayNode, wanted: string, exact: boolean): number {
  const text = (node.text ?? "").toLowerCase();
  if (!text) return 0;
  if (text === wanted) return 4;
  if (exact) return 0;
  if (text.startsWith(wanted)) return 3;
  if (new RegExp(`\\b${escapeRegExp(wanted)}\\b`).test(text)) return 2;
  return text.includes(wanted) ? 1 : 0;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isOverlayNode(node: OverlayNode): boolean {
  return node.closedShadow || node.inExtension || node.extension;
}

/** Whether a node is the kind of thing a menu puts its choices in (for `index`). */
export function isOverlayChoice(node: OverlayNode): boolean {
  const role = (node.attrs.role ?? "").toLowerCase();
  return INTERACTIVE_TAGS.has(node.tag) || CHOICE_ROLES.has(role);
}

/**
 * Ranked targets for a spec. Only nodes inside a closed shadow root or an extension frame are
 * eligible: this surface never reaches into the ordinary page. Text matches prefer the deepest
 * element that carries the words (a container's text includes everything below it).
 */
export function matchOverlayTargets(nodes: OverlayNode[], spec: OverlayTargetSpec): OverlayNode[] {
  const eligible = nodes.filter(isOverlayNode);
  const selector = typeof spec.selector === "string" ? spec.selector.trim() : "";
  if (selector) {
    return eligible
      .filter((node) => matchesSelector(node, selector))
      .sort((a, b) => b.depth - a.depth || a.order - b.order);
  }
  const wanted = wantedText(spec);
  if (wanted) {
    const exact = spec.exact === true;
    return eligible
      .map((node) => ({ node, score: textScore(node, wanted, exact) }))
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          (exact ? a.node.depth - b.node.depth : b.node.depth - a.node.depth) ||
          a.node.order - b.node.order,
      )
      .map((entry) => entry.node);
  }
  return eligible.filter(isOverlayChoice).sort((a, b) => a.depth - b.depth || a.order - b.order);
}

/** The index a numbered target names (0-based, like an array). */
export function overlayIndex(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const index = Number(value);
  return Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

/** An element whose words/role say it is password-manager autofill UI. */
export function looksLikeAutofill(node: OverlayNode): boolean {
  const role = (node.attrs.role ?? "").toLowerCase();
  if ((node.closedShadow || node.extension) && (OVERLAY_ROLES.has(role) || role === "listitem"))
    return true;
  const haystack = [
    node.attrs.role,
    node.attrs["aria-label"],
    node.attrs.id,
    node.attrs.class,
    node.attrs["data-testid"],
    node.text,
  ]
    .filter(Boolean)
    .join(" ");
  return (node.closedShadow || node.extension) && AUTOFILL_WORDS.test(haystack);
}

/** The overlay a detection should name: an extension frame first, else a closed-shadow menu. */
export function detectAutofillOverlay(nodes: OverlayNode[]): OverlayDetection {
  const candidates = nodes.filter((node) => isOverlayNode(node) && looksLikeAutofill(node));
  const extension = candidates.find((node) => node.inExtension);
  const closed = candidates.find((node) => node.closedShadow);
  const node = extension ?? closed;
  if (!node)
    return {
      present: false,
      candidates: 0,
      sample: nodes
        .filter(isOverlayNode)
        .slice(0, 5)
        .map((item) => ({
          tag: item.tag,
          ...(item.attrs.role ? { role: item.attrs.role } : {}),
          closedShadow: item.closedShadow,
          extension: item.extension,
          ...(item.text ? { text: item.text.slice(0, 60) } : {}),
        })),
    };
  const provider = providerOf(node);
  return {
    present: true,
    type: node.inExtension ? "extension-frame" : "closed-shadow",
    ...(provider ? { provider } : {}),
    frame: {
      url: node.frameUrl,
      frameId: node.frameId,
      extension: node.extension,
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
    },
    element: {
      tag: node.tag,
      ...(node.attrs.role ? { role: node.attrs.role } : {}),
      ...(node.attrs.id ? { id: node.attrs.id } : {}),
      ...(node.text ? { text: node.text.slice(0, 200) } : {}),
      backendNodeId: node.backendNodeId,
    },
    candidates: candidates.length,
  };
}

/**
 * The suggestion rows inside an autofill overlay, in reading order with duplicate labels folded
 * to the deepest node (the clickable one). Only nodes inside the detected overlay region count.
 */
export function autofillOverlayChoices(
  nodes: OverlayNode[],
  detection: OverlayDetection,
): OverlayNode[] {
  if (!detection.present) return [];
  const frameId = detection.frame?.frameId;
  const rootId = detection.element?.backendNodeId;
  const pool = nodes.filter((node) => {
    if (!isOverlayChoice(node)) return false;
    if (!(node.text ?? "").trim()) return false;
    if (detection.type === "extension-frame") {
      if (!node.inExtension) return false;
      return !frameId || node.frameId === frameId;
    }
    if (!node.closedShadow) return false;
    if (frameId && node.frameId !== frameId) return false;
    if (rootId === undefined) return true;
    return (
      node.backendNodeId === rootId ||
      node.ancestors.includes(rootId) ||
      node.closedShadowHost === rootId
    );
  });
  const byLabel = new Map<string, OverlayNode>();
  for (const node of pool) {
    const label = (node.text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!label) continue;
    const existing = byLabel.get(label);
    if (!existing || node.depth > existing.depth) byLabel.set(label, node);
  }
  return [...byLabel.values()].sort((a, b) => a.order - b.order);
}

export function providerOf(node: OverlayNode): string | undefined {
  const text = `${node.frameUrl} ${node.attrs.class ?? ""} ${node.attrs.id ?? ""}`.toLowerCase();
  if (/proton/.test(text)) return "proton-pass";
  if (/1password|onepassword/.test(text)) return "1password";
  if (/bitwarden/.test(text)) return "bitwarden";
  if (/dashlane/.test(text)) return "dashlane";
  if (/lastpass/.test(text)) return "lastpass";
  if (/keeper/.test(text)) return "keeper";
  if (/roboform/.test(text)) return "roboform";
  return undefined;
}

/** The narrow removals an eviction may use, in the one order that is safe to repeat. */
export function evictionSteps(detection: OverlayDetection): EvictionStep["step"][] {
  if (!detection.present) return [];
  // Escape first (the browser's own close), then a blur, then removing the overlay itself.
  // The order is fixed and re-checked between steps, so an eviction never removes a menu that
  // Escape already closed and never clicks anything on the page.
  return ["escape", "blur", "remove"];
}
