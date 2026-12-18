import type { BrowserSemanticNode } from "@browserkit/protocol";
import type { AxNode, AxRef } from "../native-browser-common.js";
import { elementRefKey, priorRefsByElement } from "./ref-signatures.js";
import { buildSemanticTree } from "./tree.js";
import { renderState } from "./render.js";
import { matchesQuery } from "./render-model.js";
import {
  VIEW_CHAR_LIMIT,
  clampBudget,
  type ExpandSection,
  type ResolvedClickable,
  type TreeNode,
} from "./types.js";

export interface CaptureTree {
  ax: readonly AxNode[];
  shown: readonly BrowserSemanticNode[];
  url: string;
  title?: string;
  clickables: readonly ResolvedClickable[];
  offscreen: readonly string[];
  loading?: boolean;
  dialog?: boolean;
}

export function attachClickables(
  semantic: {
    refs: Map<string, AxRef>;
    nodes: BrowserSemanticNode[];
    allocateRef?: (prefix?: string) => string;
  },
  hits: readonly ResolvedClickable[],
  query?: string,
  priorRefs?: ReadonlyMap<string, AxRef>,
): void {
  const used = new Set(semantic.nodes.map((node) => node.backendNodeId));
  const usedRefs = new Set(semantic.nodes.map((node) => node.ref));
  const priorByElement = priorRefsByElement(priorRefs);
  let next = nextRef(semantic.nodes);
  for (const ref of priorRefs?.keys() ?? []) {
    const match = /^e(\d+)$/.exec(ref);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  for (const hit of hits) {
    if (semantic.nodes.length >= 220 || used.has(hit.backendNodeId)) continue;
    if (query && !matchesQuery(`clickable ${hit.text}`, query)) continue;
    const name = hit.text.slice(0, 80);
    const role =
      hit.kind === "canvas" ? "canvas" : hit.kind === "scrollable" ? "scrollable" : "clickable";
    const identity = elementRefKey({ backendNodeId: hit.backendNodeId });
    const priorRef = priorByElement.get(identity);
    let ref: string;
    if (priorRef && /^e\d+$/.test(priorRef) && !usedRefs.has(priorRef)) {
      ref = priorRef;
    } else if (semantic.allocateRef) {
      ref = semantic.allocateRef();
    } else {
      while (usedRefs.has(`e${next}`)) next += 1;
      ref = `e${next}`;
      next += 1;
    }
    usedRefs.add(ref);
    semantic.refs.set(ref, { backendNodeId: hit.backendNodeId, role, name });
    semantic.nodes.push({ ref, backendNodeId: hit.backendNodeId, role, name });
    used.add(hit.backendNodeId);
  }
}

function nextRef(nodes: readonly BrowserSemanticNode[]): number {
  let max = -1;
  for (const node of nodes) {
    const match = /e(\d+)$/.exec(node.ref);
    const value = match?.[1] ? Number(match[1]) : -1;
    if (value > max) max = value;
  }
  return max + 1;
}

export function capturedNodes(input: CaptureTree): TreeNode[] {
  return semanticTree(input).nodes;
}

function semanticTree(input: CaptureTree) {
  return buildSemanticTree({
    ax: input.ax,
    shown: input.shown,
    url: input.url,
    ...(input.title ? { title: input.title } : {}),
    clickables: input.clickables,
    offscreen: input.offscreen,
    ...(input.loading ? { loading: true } : {}),
    ...(input.dialog ? { dialog: true } : {}),
  });
}

export function renderCaptured(
  input: CaptureTree & {
    budget?: number;
    focus?: string;
    delta?: Set<number>;
    expand?: ExpandSection[];
    truncated: boolean;
    hints?: ReadonlyMap<number, string>;
    /** What a scoped read left out, so filtered text is never mistaken for the whole page. */
    scopeNote?: string | undefined;
  },
): string {
  const budget = clampBudget(input.budget);
  const tree = semanticTree(input);
  applyHints(tree.nodes, input.hints);
  const view = renderState(tree, {
    budget,
    ...(input.focus ? { focus: input.focus } : {}),
    ...(input.delta ? { delta: input.delta } : {}),
    ...(input.expand?.length ? { expand: input.expand } : {}),
  });
  const noted = noteTruncation(view, input.truncated, budget);
  const mainNoted =
    tree.scopeNote && `${noted}\n[${tree.scopeNote}]`.length <= budget
      ? `${noted}\n[${tree.scopeNote}]`
      : noted;
  const scoped = noteScope(mainNoted, input.scopeNote, budget);
  return scoped.length > VIEW_CHAR_LIMIT ? scoped.slice(0, VIEW_CHAR_LIMIT) : scoped;
}

function applyHints(nodes: TreeNode[], hints: ReadonlyMap<number, string> | undefined): void {
  if (!hints) return;
  for (const node of nodes) {
    const hint = node.backendNodeId === undefined ? undefined : hints.get(node.backendNodeId);
    if (hint) node.hint = hint;
  }
}

function noteTruncation(view: string, truncated: boolean, budget: number): string {
  if (!truncated || view.includes("page.state({query})")) return view;
  const note = "[observation truncated; page.state({query}) for a focused look]";
  const next = view ? `${view}\n${note}` : note;
  return next.length <= budget ? next : view;
}

/** Says what a scoped snapshot excluded. Kept short; a full read is page.state() with no scope. */
function noteScope(view: string, scopeNote: string | undefined, budget: number): string {
  if (!scopeNote) return view;
  const note = `[${scopeNote}; rest of the page left out; page.state() reads it all]`;
  const next = view ? `${view}\n${note}` : note;
  return next.length <= budget ? next : view;
}
