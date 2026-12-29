import { captureViewport } from "./native-browser-viewport-capture.js";
export { captureViewport } from "./native-browser-viewport-capture.js";
import { settleBrowserPage } from "./native-browser-navigation.js";
import { keepTreeBaseline, treeBaseline } from "./native-browser-tree-baselines.js";
import {
  type BrowserSemanticNode,
  BrowserExecutorResultSchema,
  type BrowserExecutorRequest,
  type BrowserExecutorResult,
  type BrowserTargetKey,
} from "@browserkit/protocol";
import {
  type AxNode,
  type AxRef,
  sameTarget,
  targetIdentity,
  snapshotKey,
  type ScreenshotRef,
} from "./native-browser-common.js";
import { currentInventoryTabs } from "./native-inventory-client.js";
import { getAxTree, withDebugger } from "./native-browser-debugger.js";
import { onNode, queryNodes, scopedBackendIds, subtreeBackendIds } from "./native-browser-dom.js";
import { overlayBackendIds } from "./native-browser-overlay.js";
import { dropOwnOverlayNodes } from "./observe/own-overlay.js";
import { controlHint, hintTargets } from "./observe/hints.js";
import { emptyScan, readPageScan, resolveClickables } from "./observe/scan.js";
import {
  createSemanticNodes,
  filterVisibleTextNodes,
  type Options,
} from "./observe/semantic-nodes.js";
// The state module is the historical home of these two; keep the export for its callers.
export { createSemanticNodes, filterVisibleTextNodes } from "./observe/semantic-nodes.js";
import {
  attachClickables,
  capturedNodes,
  renderCaptured,
  type CaptureTree,
} from "./observe/view.js";
import { changedIds, rememberNodes, seedBaseline } from "./observe/baseline.js";
import { scopeAxToTopModal } from "./observe/modal-scope.js";
import { diffAriaSnapshot, type AriaDiffNode } from "./observe/aria-diff.js";
import { CLICKABLE_NODE_LIMIT, type ResolvedClickable, type TreeNode } from "./observe/types.js";
import { SignatureIndex, type RefReplacement } from "./observe/ref-signatures.js";
import { isScopedRead, readScopeKey, shouldDiffOnReread } from "./observe/read-scopes.js";
import { ownHosts } from "./observe/own-markers.js";
import { dialogPresent, loadingPresent } from "./observe/usable-main.js";
import {
  implicitFeedGuardForTab,
  implicitFeedGuardNote,
  type ImplicitFeedLoad,
} from "./observe/implicit-feed.js";
import { engineConfig } from "./engine-config.js";
import { recorderOf } from "./native-browser-network.js";
import {
  forgetSnapshots,
  recordSnapshotDelta,
  registerLookupSnapshot,
  registerSnapshot,
  unregisterSnapshot,
} from "./native-browser-snapshot-registry.js";
import { allocateTabRef } from "./observe/ref-counter.js";

export async function visiblePageText(debuggee: chrome.debugger.Debuggee): Promise<string> {
  const scan = await readPageScan(debuggee).catch(() => emptyScan());
  return scan.text;
}

const SCREENSHOT_MAX_AGE_MS = 60_000;
const refs = new Map<string, Map<string, AxRef>>();
/** Refs from a scoped read (a selector, interactive only): kept apart from the full tree's. */
const scopedRefs = new Map<string, Map<string, AxRef>>();
/** Retained empty hook: monotonic refs no longer transfer an id onto a replacement node. */
const replacedRefs = new Map<string, Map<string, RefReplacement>>();
const latestSnapshots = new Map<string, string>();
/** Diagnostic signatures per target and scope (the monotonic allocator owns ref reuse rules). */
const signatures = new SignatureIndex();
/** The scopes of each target that have been read since its document loaded. */
const readScopes = new Map<string, Set<string>>();
/** The document epoch each target's read state was recorded for. */
const readEpochs = new Map<string, number>();
const screenshots = new Map<string, ScreenshotRef>();
export const browserObservationRefs = { refs, scopedRefs, replacedRefs, latestSnapshots };

/** A read's own ref map: full tree or scoped, wherever its snapshot was kept. */
export function snapshotRefs(snapshotId: string): Map<string, AxRef> | undefined {
  return refs.get(snapshotId) ?? scopedRefs.get(snapshotId);
}

type RevalidateTarget = (request: BrowserExecutorRequest, tabId: number) => Promise<void>;

/** The nodes under one observed ref, or an iframe ref's whole frame. */
function rootScope(
  nodes: AxNode[],
  target: BrowserTargetKey,
  ref: string,
  chatId: string | undefined,
): AxNode[] {
  const snapshotId = latestSnapshots.get(snapshotKey(chatId, target));
  const prior = snapshotId ? snapshotRefs(snapshotId)?.get(ref) : undefined;
  if (!prior)
    throw new Error(`STALE_REF: ${ref} is from an older page state; call bu.state() again`);
  const root = nodes.find((node) => node.backendDOMNodeId === prior.backendNodeId);
  if (!root)
    throw new Error(
      `STALE_REF: ${ref} no longer names an element on the page; call bu.state() again`,
    );
  if (root.frameOwner) return nodes.filter((node) => node.frameId === root.frameOwner);
  const ids = new Set<string | undefined>([root.nodeId]);
  const pending = [root.nodeId];
  while (pending.length) {
    const parent = pending.pop();
    for (const node of nodes) {
      if (node.frameId !== root.frameId || !node.parentId || node.parentId !== parent) continue;
      if (node.nodeId) {
        ids.add(node.nodeId);
        pending.push(node.nodeId);
      }
    }
  }
  return nodes.filter((node) => node.frameId === root.frameId && ids.has(node.nodeId));
}

interface PageCapture {
  ax: AxNode[];
  text: string;
  clickables: ResolvedClickable[];
  offscreen: string[];
  loading: boolean;
  dialog: boolean;
}

export async function observeSemantic(
  request: BrowserExecutorRequest,
  tab: chrome.tabs.Tab,
  revalidateTarget: RevalidateTarget,
  options: { alreadySettled?: boolean } = {},
): Promise<BrowserExecutorResult> {
  const target = targetForRequest(request);
  const current = currentInventoryTabs().find((item) => sameTarget(item.target, target));
  if (!current || current.documentEpoch !== request.expectedDocumentEpoch)
    throw new Error("TARGET_LOST");
  const captured = await withDebugger(target.tabId, (debuggee) =>
    collectPage(debuggee, request, target.tabId, revalidateTarget, options.alreadySettled),
  );
  const scoped = await scopeAx(captured.ax, request, target);
  await revalidateTarget(request, target.tabId);
  const loads = await implicitFeedLoadsFor(target.tabId, tab.url ?? current.url, captured);
  return semanticResult(
    request,
    target,
    current,
    tab,
    scoped.nodes,
    captured,
    loads,
    scoped.modalScoped,
  );
}

async function collectPage(
  debuggee: chrome.debugger.Debuggee,
  request: BrowserExecutorRequest,
  tabId: number,
  revalidateTarget: RevalidateTarget,
  alreadySettled = false,
): Promise<PageCapture> {
  await revalidateTarget(request, tabId);
  if (!alreadySettled) await settleBrowserPage(debuggee, 3000, 0);
  await revalidateTarget(request, tabId);
  const [all, scan, overlay, marked] = await Promise.all([
    getAxTree(debuggee),
    readPageScan(debuggee).catch(() => emptyScan()),
    overlayBackendIds(debuggee),
    markedOverlayIds(debuggee),
  ]);
  // Graft's own overlay is not the page: its nodes are left out of the state the agent reads.
  const ax = dropOwnOverlayNodes(
    all.filter((node) => {
      const id = node.backendDOMNodeId ?? -1;
      return !overlay.has(id) && !marked.has(id);
    }),
  );
  const clickables =
    ax.length > CLICKABLE_NODE_LIMIT
      ? []
      : await resolveClickables(debuggee, scan.clickables).catch(() => []);
  return {
    ax,
    text: scan.text,
    clickables,
    offscreen: scan.offscreen,
    loading: scan.loading === true || loadingPresent(ax),
    dialog: scan.dialog === true || dialogPresent(ax),
  };
}

async function implicitFeedLoadsFor(
  tabId: number,
  routeUrl: string | undefined,
  captured: PageCapture,
): Promise<ImplicitFeedLoad[]> {
  const enabled = await engineConfig.implicitFeedGuard?.().catch(() => false);
  if (!enabled || !routeUrl) return [];
  const entries = recorderOf(tabId)?.entries.values();
  const requests = entries
    ? [...entries].map((entry) => ({
        url: entry.url,
        method: entry.method,
        ...(entry.type ? { type: entry.type } : {}),
        ...(entry.requestBody ? { requestBody: entry.requestBody } : {}),
        ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
      }))
    : [];
  return implicitFeedGuardForTab(tabId).inspect({
    enabled,
    routeUrl,
    dialogOpen: captured.dialog,
    requests,
  });
}

/** Subtrees under an overlay marker: Graft UI the extension still tags, plus hosts known here. */
async function markedOverlayIds(debuggee: chrome.debugger.Debuggee): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const backendNodeId of ownHosts(debuggee.tabId)) ids.add(backendNodeId);
  const hosts = await queryNodes(debuggee, {
    by: "css",
    value: "[data-v-7f3a2c1e]",
  }).catch(() => [] as number[]);
  for (const backendNodeId of hosts) {
    const subtree = await subtreeBackendIds(debuggee, { backendNodeId }, "overlayIds").catch(
      () => new Set<number>(),
    );
    for (const id of subtree) ids.add(id);
    ids.add(backendNodeId);
  }
  return ids;
}

async function scopeAx(
  ax: AxNode[],
  request: BrowserExecutorRequest,
  target: BrowserTargetKey,
): Promise<{ nodes: AxNode[]; modalScoped: boolean }> {
  const step = request.step.op === "observe" ? request.step : undefined;
  if (step?.root)
    return { nodes: rootScope(ax, target, step.root, request.chatId), modalScoped: false };
  if (step?.selector) {
    const ids = await withDebugger(target.tabId, (debuggee) =>
      scopedBackendIds(debuggee, step.selector ?? ""),
    );
    return {
      nodes: ax.filter((node) => ids.has(node.backendDOMNodeId ?? -1)),
      modalScoped: false,
    };
  }
  const modal = scopeAxToTopModal(ax);
  return { nodes: modal.nodes, modalScoped: modal.scoped };
}

async function semanticResult(
  request: BrowserExecutorRequest,
  target: BrowserTargetKey,
  current: { documentEpoch: number; url: string },
  tab: chrome.tabs.Tab,
  scoped: AxNode[],
  captured: PageCapture,
  implicitFeedLoads: readonly ImplicitFeedLoad[] = [],
  modalScoped = false,
): Promise<BrowserExecutorResult> {
  const step = request.step.op === "observe" ? request.step : undefined;
  const options = step ?? {};
  const key = snapshotKey(request.chatId, target);
  const scopeKey = readScopeKey(step);
  const scopeIndexKey = `${key}|${scopeKey}`;
  const scopedRead = isScopedRead(step);
  // A new document retires every ref, signature and read scope of the old one.
  const priorEpoch = readEpochs.get(key);
  if (priorEpoch !== undefined && priorEpoch !== current.documentEpoch) {
    readScopes.delete(key);
    signatures.deletePrefix(`${key}|`);
    forgetSnapshots(key);
  }
  readEpochs.set(key, current.documentEpoch);
  const seen = readScopes.get(key) ?? new Set<string>();
  // A read the engine makes on its own behalf (resolving a locator's role and name) is not the
  // agent's read of this page: it must not turn the agent's first full read into a diff.
  const lookup = step?.lookup === true;
  const autoDiff = !lookup && shouldDiffOnReread(step, seen);
  const priorSnapshotId = latestSnapshots.get(key);
  const visible = filterVisibleTextNodes(scoped, captured.text);
  // An unchanged element keeps its ref; a new element takes the next id from the tab's monotonic
  // counter (per frame prefix), so an old id never comes back on a different element.
  const tabKey = targetIdentity(target);
  // Lookup reads resolve a locator on the engine's behalf: they never touch the agent's counter.
  const refTabKey = lookup ? `lookup:${tabKey}` : tabKey;
  const allocateRef = (prefix?: string) => allocateTabRef(refTabKey, prefix);
  const priorRefs =
    !lookup && priorEpoch === current.documentEpoch && priorSnapshotId
      ? snapshotRefs(priorSnapshotId)
      : undefined;
  const semantic = createSemanticNodes(visible, options, {
    ...(priorRefs ? { refs: priorRefs } : {}),
    ...(signatures.get(scopeIndexKey) ? { signatures: signatures.get(scopeIndexKey) } : {}),
    allocateRef,
  });
  const previous = {
    full: refs.get(priorSnapshotId ?? ""),
    scopeSignatures: signatures.get(scopeIndexKey),
    readScopes: readScopes.get(key),
  };
  const snapshotId = crypto.randomUUID();
  try {
    attachClickables(semantic, captured.clickables, step?.query, priorRefs);
    const fullNodes = viewNodes(visible, options, semantic.nodes, step?.query);
    const pinKey = `${targetIdentity(target)}:${current.documentEpoch}`;
    const baseline = baselineFor(fullNodes, semantic.nodes, step);
    const delta = changedIds(pinKey, baseline, Boolean(step?.delta) || autoDiff);
    const shouldPin = !lookup && (Boolean(step?.pin) || Boolean(step?.delta) || autoDiff);
    if (shouldPin) rememberNodes(pinKey, baseline, true);
    else if (!lookup && !scopedRead) seedBaseline(pinKey, baseline);
    for (const ref of semantic.refs.values()) ref.documentEpoch = current.documentEpoch;
    if (lookup) {
      // An internal lookup resolves a locator but never becomes the agent's page state: its own
      // bounded validity set cannot evict the reads and refs the agent is still holding.
      registerLookupSnapshot(key, snapshotId, semantic.refs);
    } else {
      // A scoped read stays apart: it never retires the full tree's refs, and only becomes the
      // target's latest read when nothing else has been read yet.
      if (scopedRead) {
        scopedRefs.set(snapshotId, semantic.refs);
        if (!priorSnapshotId) latestSnapshots.set(key, snapshotId);
      } else {
        refs.set(snapshotId, semantic.refs);
        latestSnapshots.set(key, snapshotId);
      }
      if (semantic.replaced.size) replacedRefs.set(snapshotId, semantic.replaced);
      signatures.set(scopeIndexKey, semantic.signatures);
      readScopes.set(key, new Set([...seen, scopeKey]));
      registerSnapshot(key, snapshotId, semantic.refs);
      recordSnapshotDelta(
        key,
        semantic.nodes.map((node) => ({ ref: node.ref, role: node.role, name: node.name })),
      );
      trimOldRefs(snapshotId);
    }
    // An explicit {diff: true} is the terse id summary. An automatic reread diffs through the
    // delta view instead: the changed lines themselves, marked, are what the agent can act on.
    const diff = step?.diff
      ? compareTree(targetIdentity(target), current.documentEpoch, semantic.nodes)
      : undefined;
    const url = tab.url ?? current.url;
    const hints = await loadSnapshotHints(target.tabId, {
      ax: scoped,
      shown: fullNodes,
      url,
      clickables: clickableHits(semantic.nodes),
      offscreen: captured.offscreen,
      ...(tab.title ? { title: tab.title } : {}),
    });
    const baseView = viewOf(
      step,
      scoped,
      fullNodes,
      semantic,
      captured,
      url,
      tab.title,
      delta,
      hints,
      modalScoped,
    );
    const view = implicitFeedLoads.length
      ? `${baseView}\n[${implicitFeedGuardNote(implicitFeedLoads)}]`.slice(0, 40_000)
      : baseView;
    return BrowserExecutorResultSchema.parse({
      kind: "semantic",
      source: "website",
      trust: "untrusted",
      target,
      documentEpoch: current.documentEpoch,
      snapshotId,
      url,
      nodes: semantic.nodes,
      truncated: semantic.truncated,
      text: captured.text,
      view,
      ...(captured.loading ? { loading: true } : {}),
      ...(implicitFeedLoads.length ? { implicitFeedLoads: [...implicitFeedLoads] } : {}),
      ...(diff ? { diff } : {}),
      ...(semantic.replaced.size ? { replacedRefs: [...semantic.replaced.keys()] } : {}),
    });
  } catch (error) {
    // Nothing half-registered: the refs an agent held before this attempt still resolve.
    rollbackRead({ key, scopeIndexKey, snapshotId, priorSnapshotId, previous, lookup });
    throw error;
  }
}

function rollbackRead(input: {
  key: string;
  scopeIndexKey: string;
  snapshotId: string;
  priorSnapshotId: string | undefined;
  lookup: boolean;
  previous: {
    full: Map<string, AxRef> | undefined;
    scopeSignatures: Map<string, string> | undefined;
    readScopes: Set<string> | undefined;
  };
}): void {
  refs.delete(input.snapshotId);
  scopedRefs.delete(input.snapshotId);
  replacedRefs.delete(input.snapshotId);
  unregisterSnapshot(input.key, input.snapshotId);
  if (input.lookup) return;
  if (input.priorSnapshotId) {
    if (input.previous.full) refs.set(input.priorSnapshotId, input.previous.full);
    latestSnapshots.set(input.key, input.priorSnapshotId);
  } else {
    latestSnapshots.delete(input.key);
  }
  if (input.previous.scopeSignatures)
    signatures.set(input.scopeIndexKey, input.previous.scopeSignatures);
  else signatures.delete(input.scopeIndexKey);
  if (input.previous.readScopes) readScopes.set(input.key, input.previous.readScopes);
  else readScopes.delete(input.key);
}

function viewNodes(
  visible: AxNode[],
  options: Options,
  filtered: BrowserSemanticNode[],
  query: string | undefined,
): BrowserSemanticNode[] {
  if (!query) return filtered;
  return createSemanticNodes(visible, withoutQuery(options)).nodes;
}

function withoutQuery(options: Options): Options {
  const rest = { ...options };
  delete rest.query;
  return rest;
}

function baselineFor(
  fullNodes: readonly BrowserSemanticNode[],
  nodes: BrowserSemanticNode[],
  step:
    | { query?: string | undefined; pin?: boolean | undefined; delta?: boolean | undefined }
    | undefined,
): BrowserSemanticNode[] {
  if (!step?.query || (!step.pin && !step.delta)) return nodes;
  return fullNodes.concat(nodes.filter((node) => CLICKABLE_LIKE.has(node.role)));
}

function viewOf(
  step:
    | {
        query?: string | undefined;
        root?: string | undefined;
        selector?: string | undefined;
        budget?: number | undefined;
        expand?: ("nav" | "footer" | "all")[] | undefined;
        diff?: boolean | undefined;
      }
    | undefined,
  ax: readonly AxNode[],
  shown: readonly BrowserSemanticNode[],
  semantic: { nodes: BrowserSemanticNode[]; truncated: boolean },
  captured: PageCapture,
  url: string,
  title: string | undefined,
  delta: Set<number> | undefined,
  hints: ReadonlyMap<number, string>,
  modalScoped = false,
): string {
  const note = scopeNote(step) ?? (modalScoped ? "scoped to open modal dialog" : undefined);
  return renderCaptured({
    ax,
    shown,
    url,
    clickables: clickableHits(semantic.nodes),
    offscreen: captured.offscreen,
    loading: captured.loading,
    dialog: captured.dialog,
    truncated: semantic.truncated,
    hints,
    ...(title ? { title } : {}),
    ...(step?.budget !== undefined ? { budget: step.budget } : {}),
    ...(step?.query ? { focus: step.query } : {}),
    ...(delta ? { delta } : {}),
    ...(step?.expand?.length ? { expand: step.expand } : {}),
    ...(note ? { scopeNote: note } : {}),
  });
}

/** The short "what this read excluded" note for a scoped state/observe call. */
function scopeNote(
  step:
    | { query?: string | undefined; root?: string | undefined; selector?: string | undefined }
    | undefined,
): string | undefined {
  if (!step) return undefined;
  if (step.selector) return `scoped to selector ${clipText(step.selector, 60)}`;
  if (step.root) return "scoped to a subtree";
  if (step.query) return `only lines matching ${clipText(step.query, 40)}`;
  return undefined;
}

function clipText(value: string, max: number): string {
  const text = `"${value.replace(/\s+/g, " ").slice(0, max)}"`;
  return value.length > max ? `${text.slice(0, -1)}…"` : text;
}

const CLICKABLE_LIKE = new Set(["clickable", "scrollable", "canvas"]);

function clickableHits(nodes: readonly BrowserSemanticNode[]): CaptureTree["clickables"] {
  return nodes.flatMap((node) =>
    CLICKABLE_LIKE.has(node.role) && node.backendNodeId !== undefined
      ? [{ backendNodeId: node.backendNodeId, text: node.name }]
      : [],
  );
}

async function loadSnapshotHints(tabId: number, input: CaptureTree): Promise<Map<number, string>> {
  try {
    return await withDebugger(tabId, (debuggee) =>
      readControlHints(debuggee, capturedNodes(input)),
    );
  } catch {
    return new Map();
  }
}

async function readControlHints(
  debuggee: chrome.debugger.Debuggee,
  nodes: readonly TreeNode[],
): Promise<Map<number, string>> {
  const found = await Promise.all(
    hintTargets(nodes).map(async (node) => {
      const id = node.backendNodeId;
      if (id === undefined) return undefined;
      const text = await onNode<string>(debuggee, id, controlHint).catch(() => "");
      return typeof text === "string" && text.trim() ? ([id, text.trim()] as const) : undefined;
    }),
  );
  return new Map(found.flatMap((item) => (item ? [item] : [])));
}

export function compareTree(
  key: string,
  documentEpoch: number,
  nodes: readonly Record<string, unknown>[],
): {
  added: number[];
  removed: number[];
  changed: number[];
  unchanged: number;
  lines: string[];
  truncated?: boolean;
  reset?: boolean;
} {
  const previous = treeBaseline(key);
  const usable = previous && previous.documentEpoch === documentEpoch ? previous.nodes : undefined;
  const diff = diffAriaSnapshot(usable, nodes as unknown as AriaDiffNode[]);
  keepTreeBaseline(key, { documentEpoch, nodes: diff.baseline });
  const { baseline: _baseline, ...result } = diff;
  return result;
}

function targetForRequest(request: BrowserExecutorRequest): BrowserTargetKey {
  if (
    request.step.op === "listTabs" ||
    request.step.op === "openTab" ||
    request.step.op === "attachTab"
  )
    throw new Error("INVALID_TARGET");
  return request.step.target;
}

function trimOldRefs(snapshotId: string): void {
  for (const prior of refs.keys()) if (prior !== snapshotId && refs.size > 8) refs.delete(prior);
  for (const prior of scopedRefs.keys())
    if (prior !== snapshotId && scopedRefs.size > 8) scopedRefs.delete(prior);
  for (const prior of replacedRefs.keys())
    if (prior !== snapshotId && replacedRefs.size > 8) replacedRefs.delete(prior);
  for (const [key, id] of latestSnapshots) if (!snapshotRefs(id)) latestSnapshots.delete(key);
}

export async function captureScreenshot(
  request: BrowserExecutorRequest,
  tab: chrome.tabs.Tab,
  revalidateTarget: RevalidateTarget,
): Promise<BrowserExecutorResult> {
  const target = targetForRequest(request);
  const format = request.step.op === "observe" ? (request.step.format ?? "jpeg") : "jpeg";
  const result = await withDebugger(target.tabId, async (debuggee) => {
    await revalidateTarget(request, target.tabId);
    const fullSize = request.step.op === "observe" && request.step.fullSize === true;
    const capture = await captureViewport(debuggee, format, { fullSize });
    await revalidateTarget(request, target.tabId);
    const screenshotId = crypto.randomUUID();
    const capturedAt = Date.now();
    screenshots.set(screenshotId, {
      target,
      epoch: request.expectedDocumentEpoch ?? -1,
      viewport: capture.viewport,
      capturedAt,
      fingerprint: capture.fingerprint,
      scrollX: capture.scrollX,
      scrollY: capture.scrollY,
    });
    while (screenshots.size > 8) screenshots.delete(screenshots.keys().next().value ?? "");
    return {
      kind: "screenshot" as const,
      source: "website" as const,
      trust: "untrusted" as const,
      target,
      documentEpoch: request.expectedDocumentEpoch ?? -1,
      screenshotId,
      url: tab.url ?? "",
      viewport: capture.viewport,
      capturedAt,
      mimeType: capture.mimeType,
      dataBase64: capture.dataBase64,
    };
  });
  return BrowserExecutorResultSchema.parse(result);
}

export function screenshotPoint(
  id: string,
  target: BrowserTargetKey,
  epoch: number,
): ScreenshotRef {
  const screenshot = screenshots.get(id);
  if (
    !screenshot ||
    !sameTarget(screenshot.target, target) ||
    screenshot.epoch !== epoch ||
    Date.now() - screenshot.capturedAt > SCREENSHOT_MAX_AGE_MS
  )
    throw new Error("STALE_REF");
  return screenshot;
}
