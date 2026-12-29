// Scopes a semantic snapshot to the topmost open modal dialog when present so agents do not
// act behind backdrops or waste tokens on inert page content. Traverses open shadow-root hosts
// and childIds edges so web-component dialogs are scoped reliably.

import type { AxNode } from "../native-browser-common.js";
import { textValue } from "../native-browser-common.js";

type AxNodeWithShadow = AxNode & {
  childIds?: readonly string[];
  shadowRoot?: { nodeId?: string };
};

function prop(node: AxNode, name: string): unknown {
  return node.properties?.find((item) => item.name === name)?.value?.value;
}

function roleOf(node: AxNode): string {
  return textValue(node.role?.value).toLowerCase();
}

function isDialogRole(role: string): boolean {
  return role === "dialog" || role === "alertdialog";
}

function isModalDialog(node: AxNode): boolean {
  const modal = prop(node, "modal");
  return modal === true || modal === "true";
}

function isHiddenOrInert(node: AxNode): boolean {
  const hidden = prop(node, "hidden");
  if (hidden === true || hidden === "true") return true;
  const inert = prop(node, "inert");
  return inert === true || inert === "true";
}

function addChild(children: Map<string, AxNode[]>, parentId: string, child: AxNode): void {
  const list = children.get(parentId) ?? [];
  if (!list.includes(child)) list.push(child);
  children.set(parentId, list);
}

/**
 * Returns the reachable subtree of the topmost open modal dialog when one exists, or the
 * original AX list unchanged otherwise. Prefers `modal=true` dialogs over non-modal dialogs
 * and selects the innermost (leaf) dialog when dialogs are nested. Follows `parentId`,
 * `childIds`, and open `#shadow-root` host links; ignores structural `ignored: true` shadow
 * wrapper ancestors that are neither hidden nor inert.
 */
export function scopeAxToTopModal(ax: readonly AxNode[]): {
  nodes: AxNode[];
  modal?: AxNode;
  scoped: boolean;
} {
  if (!ax.length) return { nodes: [...ax], scoped: false };
  const byId = new Map<string, AxNode>();
  const children = new Map<string, AxNode[]>();
  const parentOf = new Map<string, string>();
  for (const node of ax) {
    if (node.nodeId) byId.set(node.nodeId, node);
  }
  for (const raw of ax) {
    const node = raw as AxNodeWithShadow;
    if (node.parentId && node.nodeId) {
      addChild(children, node.parentId, node);
      if (!parentOf.has(node.nodeId)) parentOf.set(node.nodeId, node.parentId);
    }
    if (node.nodeId && Array.isArray(node.childIds)) {
      for (const childId of node.childIds) {
        const child = byId.get(childId);
        if (!child) continue;
        addChild(children, node.nodeId, child);
        if (!parentOf.has(childId)) parentOf.set(childId, node.nodeId);
      }
    }
    const shadowId = node.shadowRoot?.nodeId;
    if (node.nodeId && shadowId) {
      const shadowNode = byId.get(shadowId);
      if (shadowNode) {
        addChild(children, node.nodeId, shadowNode);
        if (!parentOf.has(shadowId)) parentOf.set(shadowId, node.nodeId);
      }
    }
  }

  const getParent = (node: AxNode): AxNode | undefined => {
    const pid = node.parentId ?? (node.nodeId ? parentOf.get(node.nodeId) : undefined);
    return pid ? byId.get(pid) : undefined;
  };

  const isReachable = (node: AxNode): boolean => {
    if (node.ignored === true || isHiddenOrInert(node)) return false;
    let current = getParent(node);
    for (let depth = 0; current && depth < 200; depth++) {
      // Truly hidden or inert ancestors block reachability. Structural ignored nodes (e.g.
      // open #shadow-root wrappers / custom-element hosts) may enclose visible modal dialogs.
      if (isHiddenOrInert(current)) return false;
      current = getParent(current);
    }
    return true;
  };

  const openDialogs = ax.filter((node) => {
    if (!node.nodeId || !isDialogRole(roleOf(node))) return false;
    return isReachable(node);
  });
  if (!openDialogs.length) return { nodes: [...ax], scoped: false };

  const modalDialogs = openDialogs.filter(isModalDialog);
  const candidates = modalDialogs.length ? modalDialogs : openDialogs;

  const isAncestor = (ancestorId: string, node: AxNode): boolean => {
    let current = getParent(node);
    for (let depth = 0; current && depth < 200; depth++) {
      if (current.nodeId === ancestorId) return true;
      current = getParent(current);
    }
    return false;
  };

  // Pick leaf dialogs (dialogs that do not contain another candidate dialog); if multiple
  // sibling leaves exist, prefer the last one in tree order (topmost overlay).
  const leaves = candidates.filter(
    (candidate) =>
      !candidates.some(
        (other) => other !== candidate && candidate.nodeId && isAncestor(candidate.nodeId, other),
      ),
  );
  const topModal = leaves.at(-1);
  if (!topModal?.nodeId) return { nodes: [...ax], scoped: false };

  const subtreeIds = new Set<string>();
  const stack: AxNode[] = [topModal];
  while (stack.length) {
    const current = stack.pop();
    if (!current?.nodeId || subtreeIds.has(current.nodeId)) continue;
    subtreeIds.add(current.nodeId);
    for (const child of children.get(current.nodeId) ?? []) stack.push(child);
  }

  // Require at least one descendant node inside the dialog before hiding the rest of the page.
  if (subtreeIds.size <= 1) return { nodes: [...ax], scoped: false };

  const nodes = ax.filter((node) => node.nodeId && subtreeIds.has(node.nodeId));
  return { nodes, modal: topModal, scoped: true };
}
