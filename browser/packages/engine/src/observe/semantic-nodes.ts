// The accessibility tree kept as the agent's numbered view: which nodes matter, the order they
// print in, and the refs they carry. Every read takes fresh ids from the tab's monotonic
// allocator (see ref-counter), so an id never moves to a different element after a remount.
import type { BrowserSemanticNode } from "@browserkit/protocol";
import { booleanProperty, textValue } from "../native-browser-common.js";
import type { AxNode, AxRef } from "../native-browser-common.js";
import { unusableMainIds } from "./usable-main.js";
import { nestedLabels } from "./nested-label.js";
import {
  elementRefKey,
  priorRefsByElement,
  refSignature,
  type RefReplacement,
} from "./ref-signatures.js";
import { matchesQuery } from "./render-model.js";

const interactiveRoles = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "option",
  "treeitem",
  "listbox",
  "menuitemcheckbox",
  "menuitemradio",
]);
export interface Options {
  query?: string | undefined;
  interactive?: boolean | undefined;
  /** Keep every relevant node instead of the 180 most useful. */
  all?: boolean | undefined;
  /** Headings, landmarks and controls only; body text is left out. */
  summary?: boolean | undefined;
  /** Nodes the accessibility tree marks ignored (hidden from assistive tech). */
  includeHidden?: boolean | undefined;
  /** Leave out static text and paragraphs. */
  noText?: boolean | undefined;
  /** Only nodes at most this many levels below the root. */
  depth?: number | undefined;
  /** Short names and values, no state properties. */
  compact?: boolean | undefined;
  /** Drop nodes from the end until the observation fits. */
  maxBytes?: number | undefined;
  /** Only this ref's subtree (or, for an iframe ref, that frame's document). */
  root?: string | undefined;
}

const SUMMARY_ROLES = new Set([
  "heading",
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "tab",
  "switch",
  "menuitem",
  "menuitemcheckbox",
  "slider",
  "spinbutton",
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "form",
  "search",
  "dialog",
  "alertdialog",
]);

function depthsOf(nodes: AxNode[]): Map<string, number> {
  const parents = new Map(
    nodes.filter((node) => node.nodeId).map((node) => [node.nodeId as string, node.parentId]),
  );
  const depths = new Map<string, number>();
  const depthOf = (id: string | undefined, seen = 0): number => {
    if (!id || seen > 200) return 0;
    const known = depths.get(id);
    if (known !== undefined) return known;
    const depth = 1 + depthOf(parents.get(id), seen + 1);
    depths.set(id, depth);
    return depth;
  };
  for (const node of nodes) if (node.nodeId) depthOf(node.nodeId);
  return depths;
}
export function filterVisibleTextNodes(nodes: AxNode[], visibleText: string): AxNode[] {
  const normalized = visibleText.replace(/\s+/g, " ").toLowerCase();
  // No scan text at all means the page scan failed or timed out, not that the page has no
  // text: keeping the AX text is the safe failure mode (ignored nodes are still dropped
  // downstream), while filtering on an empty string would strip every text node.
  if (!normalized.trim()) return nodes;
  return nodes.filter((node) => {
    if (!["statictext", "heading", "paragraph"].includes(textValue(node.role?.value).toLowerCase()))
      return true;
    const text = textValue(node.name?.value).replace(/\s+/g, " ").trim().toLowerCase();
    return !text || normalized.includes(text);
  });
}
function relevant(node: AxNode, options: Options, depth: number): boolean {
  const role = textValue(node.role?.value).toLowerCase();
  const name = textValue(node.name?.value).trim();
  if (node.backendDOMNodeId === undefined || !role) return false;
  if (node.ignored && options.includeHidden !== true) return false;
  if (options.depth !== undefined && depth > options.depth) return false;
  if (options.interactive && !interactiveRoles.has(role)) return false;
  const textRole = ["statictext", "paragraph", "inlinetextbox"].includes(role);
  if (options.noText && textRole) return false;
  if (options.summary && textRole) return false;
  if (options.summary && !SUMMARY_ROLES.has(role) && !interactiveRoles.has(role)) return false;
  if (!name && !interactiveRoles.has(role) && !SUMMARY_ROLES.has(role)) return false;
  if (["generic", "none", "presentation", "inlinetextbox"].includes(role)) return false;
  return !options.query || matchesQuery(`${role} ${name}`, options.query);
}
function priority(node: AxNode): number {
  if (booleanProperty(node, "focused").focused) return 0;
  const role = textValue(node.role?.value).toLowerCase();
  // An open popover's choices (autocomplete, a select menu) are what the next step picks from.
  if (["textbox", "searchbox", "combobox", "option"].includes(role)) return 1;
  if (role === "button") return 2;
  return interactiveRoles.has(role) ? 3 : 4;
}
// Where a node sits: main content first, then the rest, then header, navigation and sidebars,
// then the footer. Snapshots list (and keep) main content before page chrome.
const REGIONS: Record<string, number> = {
  main: 0,
  banner: 2,
  navigation: 2,
  complementary: 2,
  contentinfo: 3,
};
function regionsOf(nodes: AxNode[]): Map<AxNode, number> {
  const byId = new Map(
    nodes.flatMap((node) => (node.nodeId ? [[node.nodeId, node] as const] : [])),
  );
  const memo = new Map<string, number>();
  const inertMains = unusableMainIds(nodes);
  const region = (node: AxNode | undefined, depth: number): number => {
    if (!node || depth > 200) return 1;
    if (node.nodeId && memo.has(node.nodeId)) return memo.get(node.nodeId) ?? 1;
    const role = textValue(node.role?.value).toLowerCase();
    // A main behind an open dialog is ordinary content, not the first region.
    const own = role === "main" && node.nodeId && inertMains.has(node.nodeId) ? 1 : REGIONS[role];
    const value = own ?? region(node.parentId ? byId.get(node.parentId) : undefined, depth + 1);
    if (node.nodeId) memo.set(node.nodeId, value);
    return value;
  };
  return new Map(nodes.map((node) => [node, region(node, 0)]));
}
function selectionKey(node: AxNode, region: number): number {
  const rank = priority(node);
  return rank <= 1 ? rank : region * 5 + rank;
}
/** Puts a frame's nodes right after the iframe element that owns it; ownerless frames go last. */
function orderFrameNodes(nodes: AxNode[], rootFrame?: string): AxNode[] {
  const out: AxNode[] = [];
  const done = new Set<string>();
  const emit = (frameId: string | undefined, depth: number): void => {
    if (!frameId || done.has(frameId) || depth > 12) return;
    done.add(frameId);
    for (const node of nodes) {
      if (node.frameId !== frameId) continue;
      out.push(node);
      if (node.frameOwner) emit(node.frameOwner, depth + 1);
    }
  };
  emit(rootFrame, 0);
  for (const node of nodes) if (!out.includes(node)) out.push(node);
  return out;
}

export function createSemanticNodes(
  nodes: AxNode[],
  options: Options = {},
  prior?: {
    /** Unused by the monotonic allocator; kept for callers that used to recycle refs. */
    signatures?: ReadonlyMap<string, string> | undefined;
    refs?: ReadonlyMap<string, AxRef> | undefined;
    /** The tab's monotonic allocator: each call returns a never-reused ref for this read. */
    allocateRef?: (prefix?: string) => string;
  },
): {
  refs: Map<string, AxRef>;
  nodes: BrowserSemanticNode[];
  truncated: boolean;
  signatures: Map<string, string>;
  replaced: Map<string, RefReplacement>;
  allocateRef: (prefix?: string) => string;
} {
  const rootFrame = nodes[0]?.frameId;
  const depths = depthsOf(nodes);
  const regions = regionsOf(nodes);
  const regionOf = (node: AxNode) => regions.get(node) ?? 1;
  const cap = options.summary ? 60 : options.all ? 800 : 180;
  const candidates = nodes
    .filter((node) => relevant(node, options, depthOfNode(node)))
    .map((node, index) => ({ node, index }))
    .sort((a, b) => regionOf(a.node) - regionOf(b.node) || a.index - b.index)
    .map(({ node }) => node);
  const selected = new Set(
    [...candidates]
      .sort((a, b) => selectionKey(a, regionOf(a)) - selectionKey(b, regionOf(b)))
      .slice(0, cap),
  );
  const ordered = orderFrameNodes(
    candidates.filter((node) => selected.has(node)),
    rootFrame,
  );
  const nested = nestedLabels(nodes);
  const labels = new Map<string, string>();
  const refs = new Map<string, AxRef>();
  const compact: BrowserSemanticNode[] = [];
  const priorByElement = priorRefsByElement(prior?.refs);
  const usedRefs = new Set<string>();
  const localNext = new Map<string, number>();
  if (!prior?.allocateRef) {
    // Stateless callers keep monotonic ids too: continue above the highest ref handed in.
    for (const ref of prior?.refs?.keys() ?? []) {
      const match = /^(.*)e(\d+)$/.exec(ref);
      if (!match) continue;
      const prefix = match[1] ?? "";
      localNext.set(prefix, Math.max(localNext.get(prefix) ?? 0, Number(match[2]) + 1));
    }
  }
  const allocateRef =
    prior?.allocateRef ??
    ((prefix = "") => {
      let next = localNext.get(prefix) ?? 0;
      while (usedRefs.has(`${prefix}e${next}`)) next += 1;
      localNext.set(prefix, next + 1);
      return `${prefix}e${next}`;
    });
  const entries: {
    backendNodeId: number;
    role: string;
    signatureRole: string;
    name: string;
    ref: string;
    signature: string;
    label?: string;
    frameId?: string;
    sessionId?: string;
    ignored?: boolean;
    value?: string;
    node: AxNode;
  }[] = [];
  const limit = options.compact ? 80 : 512;
  const signatureCounts = new Map<string, number>();
  for (const node of ordered) {
    const backendNodeId = node.backendDOMNodeId;
    if (backendNodeId === undefined) continue;
    const role = textValue(node.role?.value).slice(0, 80);
    const own = textValue(node.name?.value).trim();
    const name = ((node.nodeId && nested.get(node.nodeId)) || own).slice(0, limit);
    const label =
      node.frameId && node.frameId !== rootFrame
        ? (labels.get(node.frameId) ?? `f${labels.size + 1}`)
        : undefined;
    if (label && !labels.has(node.frameId as string)) labels.set(node.frameId as string, label);
    const signatureRole = label ? `${label}:${role}` : role;
    const signatureKey = `${signatureRole.toLowerCase()}::${name.slice(0, 100)}`;
    const nth = signatureCounts.get(signatureKey) ?? 0;
    signatureCounts.set(signatureKey, nth + 1);
    const signature = refSignature(signatureRole, name, nth);
    const prefix = label ? `${label}:` : "";
    const identity = elementRefKey({
      backendNodeId,
      ...(node.frameId ? { frameId: node.frameId } : {}),
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
    });
    const priorRef = priorByElement.get(identity);
    // Keep the same DOM node's ref across reads; a fresh/remounted node takes the next new id.
    const ref =
      priorRef && priorRef.startsWith(`${prefix}e`) && !usedRefs.has(priorRef)
        ? priorRef
        : allocateRef(prefix);
    usedRefs.add(ref);
    entries.push({
      backendNodeId,
      role,
      signatureRole,
      name,
      ref,
      signature,
      ...(label ? { label } : {}),
      ...(node.frameId ? { frameId: node.frameId } : {}),
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
      ...(node.ignored ? { ignored: true } : {}),
      ...(node.value ? { value: textValue(node.value.value).slice(0, limit) } : {}),
      node,
    });
  }
  const signatures = new Map<string, string>();
  const replaced = new Map<string, RefReplacement>();
  for (const entry of entries) {
    const { node, ref } = entry;
    signatures.set(entry.signature, ref);
    refs.set(ref, {
      backendNodeId: entry.backendNodeId,
      role: textValue(node.role?.value).slice(0, 80),
      name: entry.name,
      signature: entry.signature,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.frameId ? { frameId: entry.frameId } : {}),
    });
    compact.push({
      ref,
      backendNodeId: entry.backendNodeId,
      role: entry.role,
      name: entry.name,
      ...(entry.label ? { frame: entry.label } : {}),
      ...(entry.ignored ? { hidden: true } : {}),
      ...(entry.value ? { value: entry.value } : {}),
      ...(options.compact
        ? {}
        : {
            ...booleanProperty(node, "disabled"),
            ...booleanProperty(node, "checked"),
            ...booleanProperty(node, "focused"),
            ...booleanProperty(node, "expanded"),
            ...booleanProperty(node, "selected"),
            ...booleanProperty(node, "pressed"),
            ...(node.properties?.some((p) => p.name === "pressed" && p.value?.value === "mixed")
              ? { pressed: "mixed" as const }
              : {}),
            ...(node.properties?.some((p) => p.name === "checked" && p.value?.value === "mixed")
              ? { mixed: true }
              : {}),
          }),
    });
  }
  const listed = dropMirroredControls(compact);
  for (const [ref, ax] of refs)
    if (!listed.some((node) => node.backendNodeId === ax.backendNodeId)) refs.delete(ref);
  truncateToBudget(listed, options.maxBytes);
  return {
    refs,
    nodes: listed,
    truncated: candidates.length > listed.length,
    signatures,
    replaced,
    allocateRef,
  };

  function depthOfNode(node: AxNode): number {
    return node.nodeId ? (depths.get(node.nodeId) ?? 0) : 0;
  }
}

const MIRRORED_ROLES = new Set(["button", "link"]);

/**
 * A same-page iframe often repeats the root document's chrome ("Open the transcript", "Stop").
 * Drop a non-root button or link when the root already has that role and name. A control that
 * exists only in the frame stays.
 */
function dropMirroredControls(nodes: BrowserSemanticNode[]): BrowserSemanticNode[] {
  const key = (node: BrowserSemanticNode) => `${node.role.toLowerCase()}|${node.name}`;
  const rootKeys = new Set(
    nodes.flatMap((node) =>
      node.frame || !MIRRORED_ROLES.has(node.role.toLowerCase()) ? [] : [key(node)],
    ),
  );
  if (!rootKeys.size) return nodes;
  return nodes.filter(
    (node) =>
      !node.frame || !MIRRORED_ROLES.has(node.role.toLowerCase()) || !rootKeys.has(key(node)),
  );
}

/** Drops nodes from the end until the observation fits a byte budget (never below ten). */
function truncateToBudget(nodes: BrowserSemanticNode[], maxBytes?: number): void {
  if (!maxBytes || maxBytes <= 0) return;
  while (nodes.length > 10 && JSON.stringify(nodes).length > maxBytes) nodes.pop();
}
