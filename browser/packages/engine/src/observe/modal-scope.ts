// Scopes a semantic snapshot to the topmost open modal dialog when present so agents do not
// act behind backdrops or waste tokens on inert page content.

import type { AxNode } from "../native-browser-common.js";
import { textValue } from "../native-browser-common.js";
import { axUnreachable } from "./usable-main.js";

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

/**
 * Returns the reachable subtree of the topmost open modal dialog when one exists, or the
 * original AX list unchanged otherwise. Prefers `modal=true` dialogs over non-modal dialogs
 * and selects the innermost (leaf) dialog when dialogs are nested.
 */
export function scopeAxToTopModal(ax: readonly AxNode[]): {
  nodes: AxNode[];
  modal?: AxNode;
  scoped: boolean;
} {
  if (!ax.length) return { nodes: [...ax], scoped: false };
  const byId = new Map<string, AxNode>();
  const children = new Map<string, AxNode[]>();
  for (const node of ax) {
    if (node.nodeId) byId.set(node.nodeId, node);
    if (node.parentId) {
      const list = children.get(node.parentId) ?? [];
      list.push(node);
      children.set(node.parentId, list);
    }
  }

  const isReachable = (node: AxNode): boolean => {
    let current: AxNode | undefined = node;
    for (let depth = 0; current && depth < 200; depth++) {
      if (axUnreachable(current)) return false;
      current = current.parentId ? byId.get(current.parentId) : undefined;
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
    let current = node.parentId ? byId.get(node.parentId) : undefined;
    for (let depth = 0; current && depth < 200; depth++) {
      if (current.nodeId === ancestorId) return true;
      current = current.parentId ? byId.get(current.parentId) : undefined;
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
