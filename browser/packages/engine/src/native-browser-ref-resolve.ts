// Resolving one element target to its accessibility record: a backend id, a ref from a read (with
// a bounded recovery walk when its node moved), or nothing at all when it is really gone.
import { send } from "./cdp/send.js";
import { snapshotKey, textValue, type AxNode, type AxRef } from "./native-browser-common.js";
import type { BrowserElementTarget, BrowserTargetKey } from "@browserkit/protocol";
import {
  detectRefDrift,
  isSnapshotValid,
  latestSnapshotDelta,
  snapshotRefMap,
} from "./native-browser-snapshot-registry.js";
import { recoverRefNode } from "./native-browser-ref-recovery.js";
import { pageChangedError, refDriftError } from "./observe/actionability-errors.js";

export async function describeBackend(
  debuggee: chrome.debugger.Debuggee,
  element: Extract<BrowserElementTarget, { kind: "backend" }>,
  documentEpoch?: number,
): Promise<AxRef | undefined> {
  if (documentEpoch !== undefined && documentEpoch !== element.documentEpoch)
    throw new Error("STALE_REF");
  // The observation that printed this id already carried the node's words; use them instead of
  // asking the accessibility tree again. A backend id that no longer exists fails on the first
  // DOM call (scroll, resolve or the input itself), so a stale name cannot act on another node.
  if (element.role)
    return {
      backendNodeId: element.backendNodeId,
      documentEpoch: element.documentEpoch,
      role: element.role,
      name: element.name ?? "",
    };
  // One node's accessibility record, not the whole tree: callers label receipts and compare
  // the live role and name, so an empty one is a miss, not a sparse reference.
  const partial = (await send(
    debuggee,
    "Accessibility.getPartialAXTree",
    { backendNodeId: element.backendNodeId, fetchRelatives: false },
    { label: "resolveElement" },
  ).catch(() => undefined)) as { nodes?: AxNode[] } | undefined;
  const node = partial?.nodes?.[0];
  if (!node) return undefined;
  return {
    backendNodeId: element.backendNodeId,
    documentEpoch: element.documentEpoch,
    role: textValue(node.role?.value),
    name: textValue(node.name?.value),
  };
}

export async function describeRef(
  debuggee: chrome.debugger.Debuggee,
  element: Extract<BrowserElementTarget, { kind: "ref" }>,
  target: BrowserTargetKey,
  refs: Map<string, Map<string, AxRef>>,
  latestSnapshots: Map<string, string>,
  documentEpoch?: number,
  chatId?: string,
): Promise<AxRef | undefined> {
  const key = snapshotKey(chatId, target);
  const delta = latestSnapshotDelta(key);
  if (!isCurrentRef(element, target, latestSnapshots, chatId))
    throw pageChangedError(element.ref, { delta });
  const prior = (refs.get(element.snapshotId) ?? snapshotRefMap(element.snapshotId))?.get(
    element.ref,
  );
  if (!prior) throw pageChangedError(element.ref, { delta });
  if (documentEpoch !== undefined && prior.documentEpoch !== documentEpoch)
    throw pageChangedError(element.ref, { delta });
  const where = prior.sessionId ? { ...debuggee, sessionId: prior.sessionId } : debuggee;
  // A ref names one DOM node. Once that node is gone the id is stale even when another node
  // with the same role and name took its place: never recover onto it, fail with the id.
  if (!(await nodeExists(where, prior.backendNodeId))) {
    if (prior.sessionId) {
      // A frame's DOM id is local to its session; confirm the semantic node in that frame's own
      // accessibility tree before declaring the ref stale, never on a same-named replacement.
      const tree = (await send(where, "Accessibility.getFullAXTree", undefined, {
        label: "resolveElement",
      })) as { nodes?: AxNode[] };
      const live = tree.nodes?.find((node) => node.backendDOMNodeId === prior.backendNodeId);
      if (!sameSemanticNode(live, prior)) {
        const drift = live
          ? detectRefDrift(prior, {
              role: textValue(live.role?.value),
              name: textValue(live.name?.value),
            })
          : undefined;
        throw drift?.drifted
          ? refDriftError(element.ref, drift, delta)
          : pageChangedError(element.ref, { delta });
      }
      return prior;
    }
    throw pageChangedError(element.ref, { delta });
  }
  // Check for unnamed-to-named, renamed, or role-changed drift before acting on the live node.
  const partial = (await send(
    where,
    "Accessibility.getPartialAXTree",
    { backendNodeId: prior.backendNodeId, fetchRelatives: false },
    { label: "resolveElement" },
  ).catch(() => undefined)) as { nodes?: AxNode[] } | undefined;
  const liveNode = partial?.nodes?.[0];
  if (liveNode) {
    const drift = detectRefDrift(prior, {
      role: textValue(liveNode.role?.value),
      name: textValue(liveNode.name?.value),
    });
    if (drift.drifted) throw refDriftError(element.ref, drift, delta);
  }
  return prior;
}

/** A ref whose snapshot is still one of the target's reads (its own, not only the latest). */
export function isCurrentRef(
  element: Extract<BrowserElementTarget, { kind: "ref" }>,
  target: BrowserTargetKey,
  latestSnapshots: Map<string, string>,
  chatId?: string,
): boolean {
  const key = snapshotKey(chatId, target);
  return (
    latestSnapshots.get(key) === element.snapshotId || isSnapshotValid(key, element.snapshotId)
  );
}

/**
 * Legacy helper kept for diagnostics: a ref whose node is gone is stale now (describeRef fails
 * with the ref name), so this recovery is no longer part of ref resolution.
 */
export async function recoverStale(
  debuggee: chrome.debugger.Debuggee,
  element: Extract<BrowserElementTarget, { kind: "ref" }>,
  prior: AxRef,
): Promise<AxRef> {
  const recovered = await recoverRefNode(debuggee, prior).catch(() => undefined);
  if (!recovered) throw pageChangedError(element.ref);
  const next: AxRef = { ...prior, backendNodeId: recovered.backendNodeId };
  const map = snapshotRefMap(element.snapshotId);
  if (map) map.set(element.ref, next);
  return next;
}

async function nodeExists(
  debuggee: chrome.debugger.Debuggee,
  backendNodeId: number,
): Promise<boolean> {
  const described = (await send(
    debuggee,
    "DOM.describeNode",
    { backendNodeId },
    { label: "resolveElement" },
  ).catch(() => undefined)) as { node?: unknown } | undefined;
  return Boolean(described?.node);
}

export function sameSemanticNode(live: AxNode | undefined, prior: AxRef | undefined): boolean {
  return Boolean(
    prior &&
    live &&
    textValue(live.role?.value) === prior.role &&
    textValue(live.name?.value).slice(0, 512) === prior.name,
  );
}
