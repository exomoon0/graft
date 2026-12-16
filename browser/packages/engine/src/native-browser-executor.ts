import { evalIsolated } from "./cdp/isolated-world.js";
import { onChallengePage } from "./native-browser-challenge-page.js";
import { recheckApprovedOrder } from "./native-browser-order-guard.js";
import { assertTabLocks } from "./native-browser-tab-locks.js";
import { tier0Step } from "./native-browser-tier0-step.js";
import { armVendorKinematics } from "./antibot-vendors.js";
import { noteActionTiming } from "./native-browser-action-timing.js";
import { closedByAction } from "./native-browser-closed-tab.js";
import { respondFailure, sendFailure } from "./native-browser-result.js";
import { callClass, send } from "./cdp/send.js";
import { engineConfig } from "./engine-config.js";
import { assertBrowserNetwork } from "./native-browser-dns.js";
import { inventoryMatchesRequest, isTargetStep } from "./native-browser-target-step.js";
import { isExtraStep, isPageAction } from "./native-browser-step-guards.js";
import { blockedPageError } from "./native-browser-load-result.js";
import {
  type BrowserExecutorRequest,
  type BrowserExecutorResult,
  type BrowserStep,
  BrowserExecutorRequestSchema,
  BrowserExecutorResultSchema,
  BrowserOperationResultSchema,
  type BrowserTargetKey,
} from "@browserkit/protocol";
import {
  withBrowserDebugger,
  reconnectBrowserSession,
  assertRequestActive,
  bindBrowserSession,
  browserSessionHolder,
  handleBrowserRelease,
  registerBrowserRequest,
  completeBrowserRequest,
  wantNetwork,
} from "./native-browser-session.js";
import {
  discoverFrames,
  evaluateFrame,
  frameDebuggee,
  uploadFiles,
} from "./native-browser-frames.js";
import {
  consoleCaptureEnabled,
  disableConsoleCapture,
  enableConsoleCapture,
  executeBrowserEvent,
  readDiagnostics,
} from "./native-browser-events.js";
import { executeDownload } from "./native-browser-downloads.js";
import { claimAgentTab, groupAgentTab, noteAgentStep } from "./native-browser-groups.js";
import { markAgentTabGrouped, mineTabIds, trackAgentTab } from "./native-browser-tab-cleanup.js";
import { ownerTitle } from "./native-browser-owner.js";
import { enableQuietTab } from "./native-browser-quiet.js";
import { showAgentCaption } from "./native-browser-cursor.js";
import { openTab } from "./native-browser-open-tab.js";
import { drainEvents, isEventDrain } from "./native-browser-event-drain.js";
import {
  attachTab,
  assertNotForeignTab,
  hostOf,
  isLivePage,
  listTabs,
} from "./native-browser-tabs.js";
import { handleCdpMessage, noteCdpSocket } from "./native-browser-cdp.js";
import { handleBrowserDnsMessage, installBrowserDns } from "./native-browser-dns.js";
import { guardPrivateTab } from "./native-browser-private-rules.js";
import { handlesHostPlumbing, hostPlumbing } from "./native-browser-host-plumbing.js";
import { touchSpace } from "./native-browser-spaces.js";
import { withManualScreencast } from "./native-browser-screencast.js";
import {
  activeTaps,
  injectedScripts,
  judgeStealth,
  noteInjectedScript,
  tapsNeedRuntime,
  type StealthProbe,
} from "./stealth.js";
import { controlError, controlOf, stepInput, waitForQuietUser } from "./native-browser-control.js";
import { isWriteStep, scheduleStep, schedulerStatus } from "./native-browser-scheduler.js";
import { controlOrSessionStep } from "./native-browser-extra-session.js";
import { refusedCdp } from "./native-browser-guards.js";
import {
  executeInteraction,
  focusNode,
  pressKey,
  prepareElement,
  performAction,
} from "./native-browser-input.js";
import { interactFrame } from "./native-browser-frame-input.js";
import { refreshInventoryTab, currentInventoryTabs } from "./native-inventory-client.js";
import { captureScreenshot, observeSemantic } from "./native-browser-observation.js";
import { createSemanticNodes } from "./observe/semantic-nodes.js";
import {
  type AxNode,
  sameTarget,
  BrowserActionError,
  assertOpenable,
  drivablePage,
  restrictedPage,
  restrictedPageError,
  browserErrorDetail,
  errorCode,
  sameIdentity,
  targetIdentity,
} from "./native-browser-common.js";
import { selectorState, isFocusedInput } from "./native-browser-dom.js";
import {
  navigateReady,
  executePageCode,
  primeBrowserSettle,
  settleBrowserPage,
} from "./native-browser-navigation.js";
import { executeSiteScript, handleScriptSync } from "./site-script-runtime.js";
import { browserPopups } from "./native-browser-popup.js";
import { captureFromTabStart } from "./native-browser-network.js";
import { executeCookies, type CookieStep } from "./native-browser-cookies.js";
import {
  classifyReadiness,
  humanHandoff,
  readinessSnapshotExpression,
  type ReadinessSnapshot,
} from "./readiness.js";
import { classifyBotChallenge } from "./bot-challenge.js";
import {
  bodyGlobal,
  clearGlobal,
  curlGlobal,
  getGlobal,
  harGlobal,
  originsGlobal,
  queryGlobal,
  redactStoredEntry,
  statsGlobal,
  type StoreFilter,
} from "./network-store.js";
import { guardPageCode, notePlantedScript } from "./native-browser-password-lock.js";
import { noteAgentClick } from "./native-browser-fedcm.js";
import { dialogExpectResult, noteDialogActivity } from "./evidence/dialogs.js";
import { annotateStep } from "./evidence/step-notes.js";
import { sweepBlockedAction } from "./native-browser-sweeper-runtime.js";
import type { BrowserIdentity } from "./native-worker-identity.js";

type Capability = Extract<
  BrowserStep,
  { op: "event" | "frames" | "upload" | "downloads" | "pointer" | "keys" | "reconnect" }
>;
export function isCapabilityStep(step: BrowserStep): step is Capability {
  return ["event", "frames", "upload", "downloads", "pointer", "keys", "reconnect"].includes(
    step.op,
  );
}
type Request = BrowserExecutorRequest & { step: Capability };
export async function performCapability(
  request: Request,
  revalidate: (request: BrowserExecutorRequest, tabId: number) => Promise<void>,
): Promise<BrowserExecutorResult> {
  const step = request.step,
    tabId = step.target.tabId;
  await revalidate(request, tabId);
  if (step.op === "reconnect") await reconnectBrowserSession(tabId);
  const data = await withBrowserDebugger(tabId, async (root) => {
    await revalidate(request, tabId);
    const debuggee =
      "frameId" in step ? await frameDebuggee(root, step.frameId, step.frameKey) : root;
    if (step.op === "event")
      return afterSettle(debuggee, () => executeBrowserEvent({ ...request, step }, debuggee));
    if (step.op === "frames") return executeFrame(root, debuggee, step);
    if (step.op === "upload")
      return afterSettle(debuggee, () => uploadFiles(debuggee, { ...request, step }));
    if (step.op === "downloads") return executeDownload({ ...request, step });
    if (step.op === "pointer" || step.op === "keys")
      return afterSettle(debuggee, () => executeInteraction(debuggee, step));
    return { reconnected: true, handlesMustBeRefreshed: true };
  });
  if (JSON.stringify(data).length > 1_000_000)
    throw new Error("Browser result exceeds 1 MB; select fewer fields or split the request");
  assertRequestActive(request);
  const tab = await refreshInventoryTab(tabId);
  if (!tab || !sameTarget(tab.target, step.target)) throw new Error("TARGET_LOST");
  return {
    kind: "page",
    source: "website",
    trust: "untrusted",
    target: tab.target,
    documentEpoch: tab.documentEpoch,
    url: tab.url,
    data,
  };
}
async function executeFrame(
  root: chrome.debugger.Debuggee,
  debuggee: chrome.debugger.Debuggee,
  step: Extract<BrowserStep, { op: "frames" }>,
): Promise<unknown> {
  if (step.action === "list") return discoverFrames(root);
  if (!step.frameId)
    throw new Error(
      "INVALID_TARGET: pass both frameId and frameKey from page.frames(); a frameKey alone is not a frame target",
    );
  if (step.action === "evaluate")
    return evaluateFrame(debuggee, step.frameId, step.expression ?? "");
  if (step.action === "click" || step.action === "fill") {
    const element = step.selector ?? step.backendNodeId;
    if (element === undefined) throw new Error("INVALID_TARGET");
    return interactFrame(debuggee, step.frameId, element, frameValue(step));
  }
  if (step.action === "snapshot") return frameSnapshot(debuggee, step.frameId);
  if (!step.method || /^(Browser|Target)\./.test(step.method)) throw new Error("UNSUPPORTED");
  return send(debuggee, step.method, step.params, frameOpts(step.method, step.params));
}
function frameOpts(method: string, params: unknown): { label: string; ms?: number } {
  if (callClass(method) !== "eval") return { label: "executeFrame" };
  const timeout = (params as { timeout?: unknown } | undefined)?.timeout;
  const ms =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : 5_000;
  return { label: "executeFrame", ms };
}
async function frameSnapshot(
  debuggee: chrome.debugger.Debuggee,
  frameId: string,
): Promise<unknown> {
  const tree = (await send(
    debuggee,
    "Accessibility.getFullAXTree",
    { frameId },
    { label: "frameSnapshot" },
  )) as { nodes: AxNode[] };
  return createSemanticNodes(tree.nodes);
}
function frameValue(step: Extract<BrowserStep, { op: "frames" }>): string | undefined {
  return step.action === "fill" ? (step.value ?? "") : undefined;
}
type ExtraRequest = BrowserExecutorRequest & {
  step: Extract<
    BrowserExecutorRequest["step"],
    {
      op:
        | "press"
        | "read"
        | "wait"
        | "navigate"
        | "diagnostics"
        | "console"
        | "stealth"
        | "control"
        | "session"
        | "siteScript"
        | "popups"
        | "evaluate"
        | "cdp"
        | "readiness"
        | "settle"
        | "cookies"
        | "networkStore"
        | "scheduler"
        | "waitFor";
    }
  >;
};
export async function performExtra(
  request: ExtraRequest,
  revalidate: (request: BrowserExecutorRequest, tabId: number) => Promise<void>,
): Promise<BrowserExecutorResult> {
  const tabId = request.step.target.tabId;
  const step = request.step;
  let data: unknown;
  if (step.op === "cookies") {
    // Host-wide, and never requires a debugger: no page is touched.
    await revalidate(request, tabId);
    data = await executeCookies(step as CookieStep);
  } else if (step.op === "networkStore") {
    await revalidate(request, tabId);
    data = networkStoreAction(step);
  } else if (step.op === "scheduler") {
    await revalidate(request, tabId);
    data = schedulerStatus();
  } else if (step.op === "control" || step.op === "session") {
    await revalidate(request, tabId);
    data = await controlOrSessionStep(step, request.chatId);
  } else if (step.op === "siteScript") {
    await revalidate(request, tabId);
    data = await executeSiteScript(step.action, tabId, step.definition, step.scriptId, () =>
      revalidate(request, tabId),
    );
  } else if ((data = await tier0Step(request, () => revalidate(request, tabId))) !== undefined) {
    // Read without the debugger (native-browser-tier0.ts).
  } else
    data = await withBrowserDebugger(tabId, async (debuggee) => {
      await revalidate(request, tabId);
      if (step.op === "settle") {
        const settle = await settleBrowserPage(debuggee, step.timeoutMs, Date.now(), step.quietMs);
        // A bot check is quiet while it works: a sleep waits it out in full.
        const challenge = settle.why === "quiet" && (await onChallengePage(debuggee));
        return {
          settled: settle.why === "quiet" && !challenge,
          ...(challenge ? { challenge: true } : {}),
          why: settle.why,
          waitedMs: settle.ms,
          pending: settle.pending,
          ...(settle.scrollIdleMs !== undefined ? { scrollIdleMs: settle.scrollIdleMs } : {}),
          ...(settle.scrollQuiet !== undefined ? { scrollQuiet: settle.scrollQuiet } : {}),
        };
      }
      if (step.op === "readiness") {
        const snapshot = ((await evaluate(debuggee, readinessSnapshotExpression)) ??
          {}) as ReadinessSnapshot;
        const readiness = classifyReadiness(snapshot);
        // A gate or a bot vendor switches this tab to human-paced input; a gate carries the pause.
        armVendorKinematics(tabId, readiness);
        const handoff = humanHandoff(readiness);
        // The three-way bot-challenge view rides along: non-interactive is waited out,
        // interactive hands off, block stops retries (see bot-challenge.ts).
        const botChallenge = classifyBotChallenge(snapshot);
        return { ...readiness, botChallenge, ...(handoff ? { handoff } : {}) };
      }
      if (step.op === "evaluate" || step.op === "cdp" || step.op === "waitFor") {
        if (
          step.op === "cdp" &&
          step.method === "Page.addScriptToEvaluateOnNewDocument" &&
          // A named world is isolated; no name means the page's own world.
          !String((step.params as { worldName?: unknown }).worldName ?? "")
        )
          noteInjectedScript(tabId, "a page script runs on every document");
        const result = await withManualScreencast(tabId, step.op === "cdp" ? step.method : "", () =>
          executePageCode(debuggee, { ...request, step }, () => revalidate(request, tabId)),
        );
        if (step.op === "cdp" && step.method === "Page.addScriptToEvaluateOnNewDocument")
          notePlantedScript(tabId, (result as { value?: unknown } | undefined)?.value);
        return result;
      }
      if (step.op === "press")
        return pressElement(debuggee, request, () => revalidate(request, tabId));
      if (step.op === "navigate") {
        assertOpenable(step.url);
        await assertBrowserNetwork(step.url);
        if (await engineConfig.privateNetwork())
          await guardPrivateTab(tabId, await engineConfig.privateNetworkPorts());
        // Recorded from the first request, so page.network.list() has the new page's calls.
        await captureFromTabStart(tabId);
        return navigateReady(tabId, step.url, step.timeoutMs, step.referer, step.reload === true);
      }
      if (step.op === "diagnostics") {
        await enableConsoleCapture(tabId);
        return readDiagnostics(tabId, step.clear);
      }
      if (step.op === "console") {
        if (step.action === "start") await enableConsoleCapture(tabId);
        else if (step.action === "stop") await disableConsoleCapture(tabId);
        return { capturing: consoleCaptureEnabled(tabId) };
      }
      if (step.op === "stealth")
        return judgeStealth((step.probe ?? {}) as StealthProbe, {
          runtimeEnabled: consoleCaptureEnabled(tabId) || tapsNeedRuntime(tabId),
          injectedScripts: injectedScripts(tabId),
          activeTaps: activeTaps(tabId),
        });
      if (step.op === "popups") return { tabs: await browserPopups(tabId) };
      return readOrWait(debuggee, request, () => revalidate(request, tabId));
    });
  const tab = await refreshInventoryTab(tabId);
  assertRequestActive(request);
  if (!tab || !sameTarget(tab.target, request.step.target) || !drivablePage(tab.url))
    throw new Error("TARGET_LOST");
  const encoded = JSON.stringify(data);
  // Explicit CDP calls (screenshots, PDFs, snapshots) skip the read cap; all else keeps it.
  const limit = step.op === "cdp" ? 24_000_000 : 1_000_000;
  if (encoded && encoded.length > limit)
    throw new BrowserActionError(
      "UNSUPPORTED",
      "Result exceeds its size limit; extract in smaller batches and save artifacts.",
    );
  return {
    kind: "page",
    source: "website",
    trust: "untrusted",
    target: tab.target,
    documentEpoch: tab.documentEpoch,
    url: tab.url,
    data,
  };
}
type NetworkStoreStep = Extract<BrowserStep, { op: "networkStore" }>;
/** Only the fields the store filters on, so undefined options never reach it. */
function storeFilterOf(step: NetworkStoreStep): StoreFilter {
  return {
    ...(step.match ? { match: step.match } : {}),
    ...(step.origin ? { origin: step.origin } : {}),
    ...(step.method ? { method: step.method } : {}),
    ...(step.type ? { type: step.type } : {}),
    ...(step.status === undefined ? {} : { status: step.status }),
    ...(step.static ? { static: step.static } : {}),
    ...(step.since === undefined ? {} : { since: step.since }),
    ...(step.until === undefined ? {} : { until: step.until }),
    ...(step.limit === undefined ? {} : { limit: step.limit }),
  };
}
function networkStoreAction(step: NetworkStoreStep): unknown {
  const filter = storeFilterOf(step);
  switch (step.action) {
    case "list": {
      const entries = queryGlobal(filter).map(redactStoredEntry);
      return { entries, count: entries.length };
    }
    case "get": {
      if (!step.id) return { error: "get needs an id" };
      const found = getGlobal(step.id);
      return found ? redactStoredEntry(found) : { id: step.id, found: false };
    }
    case "body":
      return step.id ? bodyGlobal(step.id) : { error: "body needs an id" };
    case "curl":
      return step.id
        ? { curl: curlGlobal(step.id, step.secrets === true) }
        : { error: "curl needs an id" };
    case "origins":
      return { origins: originsGlobal() };
    case "stats":
      return statsGlobal();
    case "clear":
      return clearGlobal();
    case "har":
      return harGlobal(filter);
  }
}
async function readOrWait(
  debuggee: chrome.debugger.Debuggee,
  request: ExtraRequest,
  revalidate: () => Promise<void>,
): Promise<unknown> {
  const step = request.step;
  if (step.op === "read")
    return evaluate(
      debuggee,
      `(${extract.toString()})(${JSON.stringify(step.selector)},${step.limit},${step.textLimit},${JSON.stringify(step.attributes)})`,
    );
  if (step.op !== "wait") throw new Error("UNSUPPORTED");
  const deadline = Date.now() + step.timeoutMs;
  while (Date.now() < deadline) {
    await revalidate();
    const found = await evaluate(
      debuggee,
      `(${selectorState.toString()})(${JSON.stringify(step.selector)},${JSON.stringify(step.state)})`,
    );
    if (found) return { found: true };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new BrowserActionError(
    "TIMEOUT",
    `Selector ${JSON.stringify(step.selector)} did not become ${step.state} within ${step.timeoutMs}ms. Inspect the page or use another selector.`,
  );
}
function extract(
  selector: string,
  limit: number,
  textLimit: number,
  attributes: string[],
): unknown {
  const elements = document.querySelectorAll(selector);
  return {
    count: elements.length,
    truncated: elements.length > limit,
    items: [...elements].slice(0, limit).map((element) => ({
      text: ((element as HTMLElement).innerText ?? element.textContent ?? "")
        .trim()
        .slice(0, textLimit),
      attributes: Object.fromEntries(
        attributes.map((attribute) => [
          attribute,
          element.getAttribute(attribute)?.slice(0, textLimit) ?? null,
        ]),
      ),
    })),
  };
}
async function evaluate(debuggee: chrome.debugger.Debuggee, expression: string): Promise<unknown> {
  const result = (await evalIsolated(
    debuggee,
    { expression, returnByValue: true },
    { label: "evaluate", ms: 5_000 },
  )) as {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
  if (result.exceptionDetails) throw new Error("INVALID_TARGET");
  return result.result?.value;
}
async function pressElement(
  debuggee: chrome.debugger.Debuggee,
  request: ExtraRequest,
  revalidate: () => Promise<void>,
) {
  if (request.step.op !== "press") throw new Error("INVALID_TARGET");
  noteActionTiming(debuggee.tabId, { tAct: Date.now() });
  if (request.step.focus === false) {
    const element = request.step.element;
    if (element.kind === "backend" && element.documentEpoch !== request.expectedDocumentEpoch)
      throw new Error("STALE_REF");
    if (!(await isFocusedInput(debuggee))) throw new Error("NOT_EDITABLE");
  } else {
    const { node } = await prepareElement(debuggee, request, request.step.element, revalidate);
    await focusNode(debuggee, node.backendNodeId);
  }
  await primeBrowserSettle(debuggee);
  await revalidate();
  await pressKey(debuggee, request.step.key);
  return { pressed: request.step.key, settle: await settleBrowserPage(debuggee) };
}
export { releaseBrowserExecutor } from "./native-browser-session.js";
const claimGenerations = new Map<string, number>();
const usedClaims = new Set<string>();
const targetChains = new Map<string, Promise<BrowserExecutorResult>>();
export function handleBrowserExecutorMessage(
  identity: BrowserIdentity,
  socket: WebSocket,
  candidate: unknown,
): boolean {
  noteCdpSocket(socket, identity);
  installBrowserDns(socket);
  if (handleBrowserDnsMessage(candidate)) return true;
  if (handlesHostPlumbing(candidate)) {
    void hostPlumbing(candidate, socket);
    return true;
  }
  if (handleCdpMessage(candidate)) return true;
  if (handleScriptSync(candidate) || handleBrowserRelease(candidate)) return true;
  const request = BrowserExecutorRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  registerBrowserRequest(request.data);
  if (isEventDrain(request.data.step)) {
    void drainEvents(request.data).then(
      (result) => sendResult(socket, request.data, result),
      (error: unknown) =>
        sendFailure(socket, request.data, errorCode(error), browserErrorDetail(error)),
    );
    return true;
  }
  if (needsClaim(request.data.step) && !claimIsFresh(request.data))
    return respondFailure(socket, request.data, "CLAIM_CONFLICT");
  const work = isTargetStep(request.data.step)
    ? enqueueTarget(request.data.step.target, () => executeStep(identity, request.data))
    : executeStep(identity, request.data);
  void work.then(
    (result) => sendResult(socket, request.data, result),
    (error: unknown) =>
      sendFailure(socket, request.data, errorCode(error), browserErrorDetail(error)),
  );
  return true;
}

function needsClaim(step: BrowserStep): boolean {
  return isWriteStep(step);
}
function claimIsFresh(request: BrowserExecutorRequest): boolean {
  if (
    !request.claimId ||
    !request.claimGeneration ||
    request.step.op === "listTabs" ||
    request.step.op === "openTab" ||
    request.step.op === "attachTab"
  )
    return false;
  const key = targetIdentity(request.step.target);
  const previous = claimGenerations.get(key) ?? 0;
  if (request.claimGeneration <= previous || usedClaims.has(request.claimId)) return false;
  usedClaims.add(request.claimId);
  if (usedClaims.size > 2048) usedClaims.delete(usedClaims.values().next().value as string);
  return true;
}
async function executeStep(
  identity: BrowserIdentity,
  request: BrowserExecutorRequest,
): Promise<BrowserExecutorResult> {
  const step = request.step;
  assertRequestActive(request);
  if (step.op === "listTabs") return listTabs(request);
  if (step.op === "openTab") return openTab(identity, request);
  if (step.op === "attachTab") return attachTab(step.target, request.chatId);
  // Another chat's tab gets a short wait: fail with TAB_BUSY, never hold this cell to deadline.
  const holder = browserSessionHolder(step.target.tabId);
  // A write into another active session's tab is a take-over: refuse it (reads keep parallel).
  if (isWriteStep(step)) assertNotForeignTab(step.target.tabId, request.chatId);
  const budgetMs = holder && holder !== request.chatId ? 5000 : undefined;
  if (controlOf(step.target.tabId) === "user" && step.op !== "control" && step.op !== "session")
    throw new Error(controlError(step.target.tabId));
  // The user clicked or typed here: wait until they are done, then carry on with this step.
  if (step.op !== "control" && step.op !== "session") await waitForQuietUser(step.target.tabId);
  if (controlOf(step.target.tabId) === "user" && step.op !== "control" && step.op !== "session")
    throw new Error(controlError(step.target.tabId));
  await assertTabLocks(step.target.tabId, step);
  if (isWriteStep(step)) activateClaim(request);
  const tab = await assertTarget(request);
  bindBrowserSession(step.target.tabId, request.chatId);
  void noteAgentStep(step.target.tabId, request.chatId);
  touchSpace(request.chatId);
  // One step per tab at a time, under the lock for what the step shares.
  return scheduleStep(
    step,
    step.target.tabId,
    async () => {
      if (isWriteStep(step)) {
        await recheckApprovedOrder(step.target.tabId);
        wantNetwork(step.target.tabId);
      }
      stepInput(step.target.tabId, true);
      noteDialogActivity(step);
      if (step.op === "click" || step.op === "hold" || step.op === "press")
        noteAgentClick(step.target.tabId);
      try {
        const result = await dispatchStep(request, step, tab).catch((error: unknown) =>
          closedByAction(request, step, tab, error),
        );
        return annotateStep(result, step.target.tabId);
      } finally {
        stepInput(step.target.tabId, false);
      }
    },
    tab.windowId,
    budgetMs,
  );
}
/** Every step that can change the page returns once it has settled, never mid-reaction. */
async function afterSettle<T>(debuggee: chrome.debugger.Debuggee, run: () => Promise<T>) {
  await primeBrowserSettle(debuggee);
  const since = Date.now();
  const value = await run();
  await settleBrowserPage(debuggee, 800, since, 80);
  return value;
}
async function dispatchStep(
  given: BrowserExecutorRequest,
  step: BrowserStep,
  tab: chrome.tabs.Tab,
): Promise<BrowserExecutorResult> {
  // The guard's own reload gives the tab a new document: the step stays bound to the same tab.
  const request = (await guardPageCode(step)) ? await rebound(given, step) : given;
  if (step.op === "dialog") return dialogExpectResult(step);
  if (isCapabilityStep(step)) return performCapability({ ...request, step }, revalidateTarget);
  if (step.op === "observe" || step.op === "navigate")
    showAgentCaption(
      { tabId: step.target.tabId },
      step.op === "navigate" ? "Opening " + hostOf(step.url) : "Reading the page",
    );
  if (step.op === "observe")
    return step.kind === "semantic"
      ? observeSemantic(request, tab, revalidateTarget)
      : captureScreenshot(request, tab, revalidateTarget);
  if (isPageAction(step)) {
    const action = { ...request, step };
    try {
      return await performAction(action, revalidateTarget);
    } catch (error) {
      // A cookie banner, promo or tour that stopped this action is closed once (reject or close
      // only) and the action runs again, so the agent never spends a turn on the overlay. Any
      // other failure is its own.
      if (!coverBlocked(error)) throw error;
      const swept = await sweepBlockedAction({
        op: step.op,
        ...("target" in step ? { target: step.target as { tabId?: number } } : {}),
      }).catch(() => undefined);
      if (!swept?.swept) throw error;
      return performAction(action, revalidateTarget);
    }
  }
  if (isExtraStep(step)) return performExtra({ ...request, step }, revalidateTarget);
  throw new Error("UNSUPPORTED");
}
async function rebound(
  request: BrowserExecutorRequest,
  step: BrowserStep,
): Promise<BrowserExecutorRequest> {
  if (!isTargetStep(step)) return request;
  const fresh = await refreshInventoryTab(step.target.tabId).catch(() => undefined);
  return fresh && sameTarget(fresh.target, step.target)
    ? { ...request, expectedDocumentEpoch: fresh.documentEpoch }
    : request;
}
// Chrome reports activation only for a focused window: ask each window at list time.
async function assertTarget(request: BrowserExecutorRequest): Promise<chrome.tabs.Tab> {
  if (!isTargetStep(request.step)) throw new Error("INVALID_TARGET");
  const target = request.step.target;
  const known = currentInventoryTabs().find((tab) => sameTarget(tab.target, target));
  if (known && !drivablePage(known.url) && restrictedPage(known.url))
    throw restrictedPageError(known.url);
  if (!inventoryMatchesRequest(known, request)) throw new Error("TARGET_LOST");
  const live = await chrome.tabs.get(target.tabId).catch(() => undefined);
  if (live?.url && !drivablePage(live.url)) {
    if (restrictedPage(live.url)) throw restrictedPageError(live.url);
    throw blockedPageError(live.url) ?? new Error("TARGET_LOST");
  }
  if (!live?.url) throw new Error("TARGET_LOST");
  const refreshed = await refreshInventoryTab(target.tabId);
  if (!inventoryMatchesRequest(refreshed, request)) throw new Error("TARGET_LOST");
  return live;
}
async function revalidateTarget(request: BrowserExecutorRequest, tabId: number): Promise<void> {
  if (isWriteStep(request.step)) assertClaimActive(request);
  if (!isTargetStep(request.step) || request.step.target.tabId !== tabId)
    throw new Error("INVALID_TARGET");
  const current = await refreshInventoryTab(tabId);
  if (!inventoryMatchesRequest(current, request)) throw new Error("TARGET_LOST");
  if (!(await isLivePage(tabId))) throw new Error("TARGET_LOST");
}
/** Whether a covering overlay stopped the action: a blocked or hidden control, never a wrong one. */
function coverBlocked(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /TARGET_BLOCKED|TARGET_HIDDEN|covered by/i.test(message);
}
function activateClaim(request: BrowserExecutorRequest): void {
  if (!isTargetStep(request.step) || !request.claimGeneration || !request.claimId)
    throw new Error("CLAIM_CONFLICT");
  const key = targetIdentity(request.step.target);
  if (request.claimGeneration <= (claimGenerations.get(key) ?? 0))
    throw new Error("CLAIM_CONFLICT");
  claimGenerations.set(key, request.claimGeneration);
}
function assertClaimActive(request: BrowserExecutorRequest): void {
  assertRequestActive(request);
  if (!isTargetStep(request.step) || !request.claimGeneration) throw new Error("CLAIM_CONFLICT");
  if (claimGenerations.get(targetIdentity(request.step.target)) !== request.claimGeneration)
    throw new Error("CLAIM_CONFLICT");
}
function enqueueTarget(
  target: BrowserTargetKey,
  action: () => Promise<BrowserExecutorResult>,
): Promise<BrowserExecutorResult> {
  const key = targetIdentity(target);
  const previous = targetChains.get(key) ?? Promise.resolve(undefined);
  const current = previous.catch(() => undefined).then(action);
  targetChains.set(key, current);
  const cleanup = () => {
    if (targetChains.get(key) === current) targetChains.delete(key);
  };
  void current.then(cleanup, cleanup);
  return current;
}
function sendResult(
  socket: WebSocket,
  request: BrowserExecutorRequest,
  result: BrowserExecutorResult,
): void {
  completeBrowserRequest(request);
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify(
      BrowserOperationResultSchema.parse({
        kind: "browser.operation.result",
        requestId: request.requestId,
        operationId: request.operationId,
        ok: true,
        result,
      }),
    ),
  );
}
/**
 * The tab as the inventory sees it now. A step stamped with a cached document epoch that a
 * navigation had just replaced was refused as TARGET_LOST (a title read right after a submit
 * that navigated a few seconds later), though the agent asked about the tab, not the old page.
 */
async function liveInventoryTab(target: BrowserTargetKey) {
  const cached = currentInventoryTabs().find((tab) => sameTarget(tab.target, target));
  if (!cached) return undefined;
  const fresh = await refreshInventoryTab(target.tabId).catch(() => undefined);
  return fresh && sameTarget(fresh.target, target) ? fresh : cached;
}
/** Runs one browser_code step inside the extension: same queueing, claims and target checks, no socket. */
export async function executeLocalBrowserStep(
  identity: BrowserIdentity,
  chatId: string,
  toolCallId: string,
  operationId: string,
  step: BrowserStep,
): Promise<BrowserExecutorResult> {
  const target = isTargetStep(step) ? step.target : undefined;
  const known = target && (await liveInventoryTab(target));
  if (target && !known) throw new Error("TARGET_LOST");
  const key = target && targetIdentity(target);
  const write = isWriteStep(step);
  const claimGeneration =
    key && write ? Math.max((claimGenerations.get(key) ?? 0) + 1, Date.now() * 1000) : undefined;
  const request = BrowserExecutorRequestSchema.parse({
    kind: "browser.operation",
    requestId: crypto.randomUUID(),
    operationId,
    toolCallId,
    chatId,
    step,
    ...(known
      ? {
          ...(write ? { claimId: crypto.randomUUID(), claimGeneration } : {}),
          expectedDocumentEpoch: known.documentEpoch,
        }
      : {}),
  });
  registerBrowserRequest(request);
  try {
    if (isEventDrain(step)) return await drainEvents(request);
    if (!target) return await executeStep(identity, request);
    return write
      ? await enqueueTarget(target, () => executeStep(identity, request))
      : await executeStep(identity, request);
  } finally {
    completeBrowserRequest(request);
  }
}
