// Protocol half: scans frames, resolves geometry, sends the click and runs the eviction.
// The pure half (parsing, matching, detection, ordering) is native-browser-overlay-shadow.ts.

import {
  autofillOverlayChoices,
  detectAutofillOverlay,
  elementText,
  evictionSteps,
  flattenPiercedDocument,
  isOverlayNode,
  matchOverlayTargets,
  overlayIndex,
  providerOf,
  EXTENSION_URL,
  wantedText,
  type CdpNode,
  type ClickOverlayResult,
  type CdpPort,
  type EvictionResult,
  type EvictionStep,
  type OverlayBox,
  type OverlayDetection,
  type OverlayFrame,
  type OverlayNode,
  type OverlayRuntime,
  type OverlayTargetSpec,
} from "./native-browser-overlay-shadow.js";

export interface OverlaySessionHint {
  targetId: string;
  sessionId: string;
  url?: string;
}

interface FrameTreePayload {
  frameTree?: {
    frame?: { id?: string; url?: string; parentId?: string };
    childFrames?: { frame?: { id?: string; url?: string; parentId?: string } }[];
  };
}

/**
 * The tab's root frame plus every chrome-extension:// frame that can be addressed as a session.
 * `Target.setAutoAttach` makes Chrome announce iframe targets (the engine's event listener keeps
 * `hints` fresh); a target that is still unattached is attached explicitly. A frame Chrome
 * refuses is simply absent: the closed-shadow half of the scan still runs.
 */
export async function discoverOverlayFrames(
  port: CdpPort,
  hints: readonly OverlaySessionHint[] = [],
): Promise<OverlayFrame[]> {
  const frames: OverlayFrame[] = [];
  const root = await port
    .send<FrameTreePayload>(undefined, "Page.getFrameTree")
    .catch(() => undefined);
  const rootFrame = root?.frameTree?.frame;
  if (rootFrame?.id) {
    frames.push({
      frameId: rootFrame.id,
      url: rootFrame.url ?? "",
      extension: EXTENSION_URL.test(rootFrame.url ?? ""),
    });
  }
  await port
    .send(undefined, "Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    .catch(() => undefined);
  const targets = await port
    .send<{ targetInfos?: { targetId: string; type: string; url: string; attached: boolean }[] }>(
      undefined,
      "Target.getTargets",
    )
    .catch(() => undefined);
  const known = new Map(hints.map((hint) => [hint.targetId, hint.sessionId]));
  const used = new Set<string>();
  for (const target of targets?.targetInfos ?? []) {
    if (!EXTENSION_URL.test(target.url)) continue;
    let sessionId = known.get(target.targetId);
    if (!sessionId && !target.attached) {
      const attached = await port
        .send<{ sessionId?: string }>(undefined, "Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        })
        .catch(() => undefined);
      sessionId = attached?.sessionId;
    }
    if (!sessionId) continue;
    used.add(target.targetId);
    const frame = await frameOfSession(port, sessionId);
    if (!frame?.id || frames.some((item) => item.frameId === frame.id)) continue;
    frames.push({
      sessionId,
      targetId: target.targetId,
      frameId: frame.id,
      url: frame.url || target.url,
      extension: true,
      ...(frame.parentId ? { parentFrameId: frame.parentId } : {}),
    });
  }
  // A target Chrome announced through auto-attach may not be in getTargets yet (or getTargets
  // may be unavailable): the session it already gave us names the same frame.
  for (const hint of hints) {
    if (used.has(hint.targetId)) continue;
    const frame = await frameOfSession(port, hint.sessionId);
    if (!frame?.id || frames.some((item) => item.frameId === frame.id)) continue;
    frames.push({
      sessionId: hint.sessionId,
      targetId: hint.targetId,
      frameId: frame.id,
      url: frame.url || hint.url || "",
      extension: true,
      ...(frame.parentId ? { parentFrameId: frame.parentId } : {}),
    });
  }
  return frames;
}

async function frameOfSession(
  port: CdpPort,
  sessionId: string,
): Promise<{ id?: string; url?: string; parentId?: string } | undefined> {
  const tree = await port
    .send<FrameTreePayload>(sessionId, "Page.getFrameTree")
    .catch(() => undefined);
  return tree?.frameTree?.frame;
}

export interface OverlayScan {
  nodes: OverlayNode[];
  closedShadowRoots: number;
  extensionFrames: number;
  frames: OverlayFrame[];
}

/** Reads each frame's pierced document and stamps every node with its frame and session. */
export async function scanOverlay(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<OverlayScan> {
  const nodes: OverlayNode[] = [];
  const closedHosts = new Set<string>();
  for (const frame of frames) {
    const document = await runtime.port
      .send<{ root?: CdpNode }>(frame.sessionId, "DOM.getDocument", {
        depth: -1,
        pierce: true,
      })
      .catch(() => undefined);
    if (!document?.root) continue;
    for (const node of flattenPiercedDocument(document.root, frame)) {
      // Graft's own cursor/box layer is never an overlay target: its transcript button and
      // living pill sit in a closed shadow root too.
      if (
        exclude.has(node.backendNodeId) ||
        node.ancestors.some((ancestor) => exclude.has(ancestor))
      )
        continue;
      if (frame.sessionId) node.sessionId = frame.sessionId;
      if (node.closedShadowHost !== undefined)
        closedHosts.add(`${frame.frameId}:${node.closedShadowHost}`);
      nodes.push(node);
    }
  }
  await addText(runtime, nodes);
  return {
    nodes,
    closedShadowRoots: closedHosts.size,
    extensionFrames: frames.filter((frame) => frame.extension).length,
    frames,
  };
}

const TEXT_LIMIT = 400;

/** Outer HTML for the overlay-region nodes, which is what a text or label target matches. */
async function addText(runtime: OverlayRuntime, nodes: OverlayNode[]): Promise<void> {
  const region = nodes.filter(isOverlayNode).slice(0, TEXT_LIMIT);
  for (const node of region) {
    const html = await runtime.port
      .send<{ outerHTML?: string }>(node.sessionId, "DOM.getOuterHTML", {
        backendNodeId: node.backendNodeId,
      })
      .catch(() => undefined);
    node.text = elementText(node, html?.outerHTML ?? "");
  }
}

interface BoxModelPayload {
  model?: { border?: number[]; content?: number[]; width?: number; height?: number };
}

/** The node's own box and the root-viewport point at its centre. */
export async function overlayGeometry(
  runtime: OverlayRuntime,
  node: OverlayNode,
): Promise<{ box: OverlayBox; point: { x: number; y: number } } | undefined> {
  const model = await runtime.port
    .send<BoxModelPayload>(node.sessionId, "DOM.getBoxModel", { backendNodeId: node.backendNodeId })
    .catch(() => undefined);
  const quad = model?.model?.border ?? model?.model?.content;
  if (!quad || quad.length < 8) return undefined;
  const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
  const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const width = Math.max(...xs) - left;
  const height = Math.max(...ys) - top;
  if (width < 2 || height < 2) return undefined;
  const point = await runtime.rootPoint(node.frameId, node.sessionId, {
    x: left + width / 2,
    y: top + height / 2,
  });
  return {
    box: { x: left, y: top, width, height },
    point,
  };
}

interface HitPayload {
  backendNodeId?: number;
  frameId?: string;
}

async function frameOwnerBackendId(
  runtime: OverlayRuntime,
  frameId: string,
  sessionId: string | undefined,
): Promise<number | undefined> {
  for (const session of [sessionId, undefined]) {
    const owner = await runtime.port
      .send<{ backendNodeId?: number }>(session, "DOM.getFrameOwner", { frameId })
      .catch(() => undefined);
    if (owner?.backendNodeId !== undefined) return owner.backendNodeId;
  }
  return undefined;
}

/** Whether the node at the click point really is the overlay (never the page underneath). */
async function pointBelongsToOverlay(
  runtime: OverlayRuntime,
  node: OverlayNode,
  point: { x: number; y: number },
): Promise<boolean | undefined> {
  const hit = await runtime.port
    .send<HitPayload>(undefined, "DOM.getNodeForLocation", {
      x: Math.round(point.x),
      y: Math.round(point.y),
      includeUserAgentShadowDOM: true,
    })
    .catch(() => undefined);
  if (hit?.backendNodeId === undefined) return undefined;
  if (hit.backendNodeId === node.backendNodeId) return true;
  if (node.ancestors.includes(hit.backendNodeId)) return true;
  const owner = await frameOwnerBackendId(runtime, node.frameId, node.sessionId);
  return owner !== undefined && owner === hit.backendNodeId;
}

function targetOf(node: OverlayNode, index?: number): NonNullable<ClickOverlayResult["target"]> {
  return {
    tag: node.tag,
    ...(node.attrs.role ? { role: node.attrs.role } : {}),
    ...(node.attrs.id ? { id: node.attrs.id } : {}),
    ...(node.text ? { text: node.text.slice(0, 200) } : {}),
    ...(index !== undefined ? { index } : {}),
    backendNodeId: node.backendNodeId,
  };
}

function frameOf(node: OverlayNode): NonNullable<ClickOverlayResult["frame"]> {
  return {
    url: node.frameUrl,
    frameId: node.frameId,
    extension: node.extension,
    ...(node.sessionId ? { sessionId: node.sessionId } : {}),
  };
}

function overlayOf(node: OverlayNode): NonNullable<ClickOverlayResult["overlay"]> {
  const provider = providerOf(node);
  return {
    type: node.inExtension ? "extension-frame" : "closed-shadow",
    ...(provider ? { provider } : {}),
  };
}

/**
 * Clicks the requested overlay target with real CDP input, after proving the point hits the
 * overlay. Every outcome is structural; a missing overlay never falls through to a page click.
 */
export async function clickExtensionOverlayWith(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  spec: OverlayTargetSpec,
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<ClickOverlayResult> {
  const scan = await scanOverlay(runtime, frames, exclude);
  const base = {
    framesScanned: frames.length,
    closedShadowRoots: scan.closedShadowRoots,
    extensionFrames: scan.extensionFrames,
  };
  if (scan.closedShadowRoots === 0 && scan.extensionFrames === 0)
    return {
      clicked: false,
      reason: "NO_OVERLAY_PRESENT",
      detail: "no closed shadow root or chrome-extension:// frame is present in this tab",
      ...base,
    };
  const ranked = matchOverlayTargets(scan.nodes, spec);
  if (!ranked.length)
    return {
      clicked: false,
      reason: "TARGET_NOT_FOUND",
      detail: describeMiss(spec, scan.nodes),
      ...base,
    };
  const index = overlayIndex(spec.index);
  const selected =
    index === undefined ? ranked : ([ranked[index]].filter(Boolean) as OverlayNode[]);
  if (!selected.length)
    return {
      clicked: false,
      reason: "TARGET_NOT_FOUND",
      detail: `only ${ranked.length} overlay target(s); index ${String(spec.index)} is out of range`,
      ...base,
    };
  const node = selected[0];
  if (node === undefined)
    return { clicked: false, reason: "TARGET_NOT_FOUND", detail: "no target", ...base };
  return clickOverlayNodeWith(runtime, node, index, base);
}

async function clickOverlayNodeWith(
  runtime: OverlayRuntime,
  node: OverlayNode,
  index: number | undefined,
  base: { framesScanned: number; closedShadowRoots: number; extensionFrames: number },
): Promise<ClickOverlayResult> {
  const geometry = await overlayGeometry(runtime, node);
  if (!geometry)
    return {
      clicked: false,
      reason: "NOT_VISIBLE",
      detail: `${node.tag} in ${node.frameUrl || "the page"} has no visible box`,
      ...base,
    };
  const hits = await pointBelongsToOverlay(runtime, node, geometry.point);
  if (hits === false)
    return {
      clicked: false,
      reason: "PAGE_UNDERNEATH",
      detail: `the point ${Math.round(geometry.point.x)},${Math.round(geometry.point.y)} hits the page, not the overlay; nothing was clicked`,
      ...base,
    };
  await runtime.click(geometry.point);
  return {
    clicked: true,
    target: targetOf(node, index),
    coordinates: { x: Math.round(geometry.point.x), y: Math.round(geometry.point.y) },
    frame: frameOf(node),
    overlay: overlayOf(node),
    ...(hits === undefined
      ? { detail: "hit test was unavailable; the box model placed the overlay at the point" }
      : {}),
    ...base,
  };
}

/** The visible suggestion labels inside the detected autofill overlay, in menu order. */
export async function listAutofillOverlayChoicesWith(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<{ detection: OverlayDetection; choices: string[]; scan: OverlayScan }> {
  const { detection, scan } = await detectAutofillOverlayWith(runtime, frames, exclude);
  if (!detection.present) return { detection, choices: [], scan };
  const choices: string[] = [];
  for (const node of autofillOverlayChoices(scan.nodes, detection).slice(0, 20)) {
    const geometry = await overlayGeometry(runtime, node);
    if (!geometry) continue;
    const label = (node.text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (label && !choices.some((item) => item.toLowerCase() === label.toLowerCase()))
      choices.push(label);
  }
  return { detection, choices, scan };
}

/** Clicks one named suggestion inside the autofill overlay, never a page element underneath. */
export async function clickAutofillOverlayChoiceWith(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  label: string,
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<ClickOverlayResult> {
  const scan = await scanOverlay(runtime, frames, exclude);
  const base = {
    framesScanned: frames.length,
    closedShadowRoots: scan.closedShadowRoots,
    extensionFrames: scan.extensionFrames,
  };
  const detection = detectAutofillOverlay(scan.nodes);
  if (!detection.present)
    return {
      clicked: false,
      reason: "NO_OVERLAY_PRESENT",
      detail: "no autofill overlay present",
      ...base,
    };
  const wanted = label.replace(/\s+/g, " ").trim().toLowerCase();
  const choices = autofillOverlayChoices(scan.nodes, detection);
  const node = choices.find(
    (item) => (item.text ?? "").replace(/\s+/g, " ").trim().toLowerCase() === wanted,
  );
  if (!node)
    return {
      clicked: false,
      reason: "TARGET_NOT_FOUND",
      detail: `suggestion ${JSON.stringify(label)} is not in the autofill menu`,
      ...base,
    };
  return clickOverlayNodeWith(runtime, node, choices.indexOf(node), base);
}

function describeMiss(spec: OverlayTargetSpec, nodes: OverlayNode[]): string {
  const region = nodes.filter(isOverlayNode);
  const seeded =
    typeof spec.selector === "string" && spec.selector.trim()
      ? `selector ${spec.selector}`
      : wantedText(spec)
        ? `text ${JSON.stringify(String(spec.text ?? spec.label))}`
        : "a numbered choice";
  const sample = region
    .filter((node) => node.text)
    .slice(0, 5)
    .map(
      (node) =>
        `${node.tag}${node.attrs.role ? `[role=${node.attrs.role}]` : ""} "${(node.text ?? "").slice(0, 60)}"`,
    );
  return `${seeded} matched none of ${region.length} node(s) inside the overlay${sample.length ? `; saw ${sample.join(", ")}` : ""}`;
}

/** The autofill surface a sign-in is fighting, read through the protocol instead of page JS. */
export async function detectAutofillOverlayWith(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<{ detection: OverlayDetection; scan: OverlayScan }> {
  const scan = await scanOverlay(runtime, frames, exclude);
  const detection = detectAutofillOverlay(scan.nodes);
  if (!detection.present) return { detection, scan };
  const node = scan.nodes.find((item) => item.backendNodeId === detection.element?.backendNodeId);
  if (!node) return { detection, scan };
  const geometry = await overlayGeometry(runtime, node);
  if (geometry) {
    detection.box = geometry.box;
    detection.frame = frameOf(node);
  }
  return { detection, scan };
}

async function removeOverlayNode(
  runtime: OverlayRuntime,
  detection: OverlayDetection,
): Promise<void> {
  const element = detection.element;
  if (!element) return;
  const session = detection.frame?.sessionId;
  const pushed = await runtime.port
    .send<{ nodeIds?: number[] }>(session, "DOM.pushNodesByBackendIdsToFrontend", {
      backendNodeIds: [element.backendNodeId],
    })
    .catch(() => undefined);
  const nodeId = pushed?.nodeIds?.[0];
  if (nodeId) {
    await runtime.port.send(session, "DOM.removeNode", { nodeId }).catch(() => undefined);
    return;
  }
  const frameId = detection.frame?.frameId;
  if (!frameId) return;
  const owner = await frameOwnerBackendId(runtime, frameId, session);
  if (owner === undefined) return;
  const ownerNode = await runtime.port
    .send<{ nodeIds?: number[] }>(undefined, "DOM.pushNodesByBackendIdsToFrontend", {
      backendNodeIds: [owner],
    })
    .catch(() => undefined);
  const ownerId = ownerNode?.nodeIds?.[0];
  if (ownerId)
    await runtime.port
      .send(undefined, "DOM.removeNode", { nodeId: ownerId })
      .catch(() => undefined);
}

/**
 * Detects an autofill/overlay surface inside a closed shadow root or an extension frame and
 * evicts it in a fixed, safe order: the browser's own Escape, a protocol blur, then removal of
 * the overlay itself. Nothing is clicked on the page, and each step is re-checked.
 */
export async function evictAutofillOverlayWith(
  runtime: OverlayRuntime,
  frames: OverlayFrame[],
  exclude: ReadonlySet<number> = new Set<number>(),
): Promise<EvictionResult> {
  const first = await detectAutofillOverlayWith(runtime, frames, exclude);
  if (!first.detection.present)
    return { detected: first.detection, evicted: true, steps: [], remaining: first.detection };
  const steps: EvictionStep[] = [];
  let remaining = first.detection;
  for (const step of evictionSteps(first.detection)) {
    let ok = true;
    let detail: string | undefined;
    try {
      if (step === "escape") await runtime.escape();
      else if (step === "blur") await runtime.blur();
      else await removeOverlayNode(runtime, remaining);
    } catch (error) {
      ok = false;
      detail = String(error instanceof Error ? error.message : error).slice(0, 200);
    }
    const next = await detectAutofillOverlayWith(runtime, frames, exclude);
    remaining = next.detection;
    steps.push({
      step,
      ok,
      overlayStillPresent: next.detection.present,
      ...(detail ? { detail } : {}),
    });
    if (!next.detection.present) break;
  }
  return { detected: first.detection, evicted: !remaining.present, steps, remaining };
}
