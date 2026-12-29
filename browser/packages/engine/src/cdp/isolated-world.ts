// Graft's own reads of a page (text, data, geometry, hit tests, overlay and challenge checks) run
// in an isolated world: the same DOM, but a separate set of JS globals. A page that wraps
// document.getElementById or Element.prototype.querySelector to catch automation never sees
// these calls, and no helper name of ours can show up in one of its Error stacks.
//
// One world per tab and session (an out-of-process frame has its own session), made lazily with
// Page.createIsolatedWorld and an empty world name, so nothing about it names Graft. The Runtime
// domain is never enabled for it: the context id comes straight from the create call. A
// navigation drops the world; the next call sees "Cannot find context", makes a fresh one and
// runs again. A page that refuses isolated worlds (some internal schemes) is evaluated in its own
// world, as before, so a read still answers.

import { send, type SendOptions } from "./send.js";
import { isContextGone, withContextRetry } from "./context-retry.js";

/** The name every Graft isolated world is made with: nothing a page or a probe can tie to us. */
export const ISOLATED_WORLD_NAME = "";

/** Replacement token exposed for cookies and storage entries inside a session-masked world. */
export const SESSION_MASK_TOKEN = "{session}";

/**
 * Self-contained preamble evaluated inside a session-masked isolated world so scripts running
 * there cannot read raw `document.cookie`, `localStorage`, or `sessionStorage` values.
 */
export const SESSION_MASKED_WORLD_PREAMBLE = `(() => {
  const TOKEN = ${JSON.stringify(SESSION_MASK_TOKEN)};
  if (globalThis.__graftSessionMasked) return true;
  Object.defineProperty(globalThis, "__graftSessionMasked", { value: true, configurable: false });
  try {
    Object.defineProperty(document, "cookie", {
      configurable: false,
      enumerable: true,
      get() { return TOKEN; },
      set() { /* masked */ },
    });
  } catch {}
  const makeMaskedStorage = (target) => {
    const noop = () => undefined;
    return new Proxy({}, {
      get(_t, prop) {
        if (prop === "getItem") return (key) => {
          try { return target && target.getItem(String(key)) !== null ? TOKEN : null; } catch { return null; }
        };
        if (prop === "setItem" || prop === "removeItem" || prop === "clear") return noop;
        if (prop === "key") return (index) => {
          try { return target ? target.key(index) : null; } catch { return null; }
        };
        if (prop === "length") {
          try { return target ? target.length : 0; } catch { return 0; }
        }
        return undefined;
      },
      set() { return true; },
    });
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      const original = globalThis[name];
      Object.defineProperty(globalThis, name, {
        configurable: false,
        enumerable: true,
        get() { return makeMaskedStorage(original); },
      });
    } catch {}
  }
  return true;
})()`;

const worlds = new Map<string, Promise<number | undefined>>();
const maskedWorlds = new Map<string, Promise<number | undefined>>();

function worldKey(debuggee: chrome.debugger.Debuggee): string | undefined {
  if (debuggee.tabId === undefined) return undefined;
  return `${debuggee.tabId}|${(debuggee as { sessionId?: string }).sessionId ?? ""}`;
}

async function makeWorld(debuggee: chrome.debugger.Debuggee): Promise<number | undefined> {
  const tree = (await send(debuggee, "Page.getFrameTree", undefined, {
    label: "isolatedWorld",
  }).catch(() => undefined)) as { frameTree?: { frame?: { id?: string } } } | undefined;
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) return undefined;
  const made = (await send(
    debuggee,
    "Page.createIsolatedWorld",
    { frameId, worldName: ISOLATED_WORLD_NAME },
    { label: "isolatedWorld" },
  ).catch(() => undefined)) as { executionContextId?: number } | undefined;
  return typeof made?.executionContextId === "number" ? made.executionContextId : undefined;
}

/** The tab's cached isolated-world context id, made on first use; undefined when none can be. */
export async function isolatedContext(
  debuggee: chrome.debugger.Debuggee,
): Promise<number | undefined> {
  const key = worldKey(debuggee);
  if (key === undefined) return makeWorld(debuggee);
  let world = worlds.get(key);
  if (!world) {
    world = makeWorld(debuggee);
    worlds.set(key, world);
  }
  const contextId = await world;
  // A failed create is not remembered: the frame may simply have been mid-commit.
  if (contextId === undefined && worlds.get(key) === world) worlds.delete(key);
  return contextId;
}

/** Runtime.evaluate in a session-masked isolated world where cookies and storage read `{session}`. */
export async function evalSessionMaskedIsolated<T = unknown>(
  debuggee: chrome.debugger.Debuggee,
  params: Record<string, unknown> & { expression: string },
  options?: SendOptions,
): Promise<T> {
  const key = worldKey(debuggee);
  const cacheKey = key === undefined ? undefined : `masked:${key}`;
  const forget = () => {
    if (cacheKey !== undefined) maskedWorlds.delete(cacheKey);
  };
  const makeMasked = async (): Promise<number | undefined> => {
    const contextId = await makeWorld(debuggee);
    if (contextId === undefined) return undefined;
    await send(
      debuggee,
      "Runtime.evaluate",
      { contextId, expression: SESSION_MASKED_WORLD_PREAMBLE, returnByValue: true },
      { label: "isolatedWorldMask", ms: 2_000 },
    ).catch(() => undefined);
    return contextId;
  };
  return withContextRetry(
    async () => {
      let contextId: number | undefined;
      if (cacheKey === undefined) {
        contextId = await makeMasked();
      } else {
        let world = maskedWorlds.get(cacheKey);
        if (!world) {
          world = makeMasked();
          maskedWorlds.set(cacheKey, world);
        }
        contextId = await world;
        if (contextId === undefined && maskedWorlds.get(cacheKey) === world) {
          maskedWorlds.delete(cacheKey);
        }
      }
      if (contextId === undefined) {
        throw new Error("ISOLATED_WORLD_UNAVAILABLE: could not create session-masked world");
      }
      const answer = (await send(
        debuggee,
        "Runtime.evaluate",
        { ...params, contextId },
        options,
      ).catch((error: unknown) => {
        if (isContextGone(error)) forget();
        throw error;
      })) as T & { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      const detail = answer?.exceptionDetails;
      if (detail && isContextGone(detail.exception?.description ?? detail.text ?? "")) {
        forget();
        throw new Error(detail.exception?.description ?? detail.text);
      }
      return answer;
    },
    { invalidate: forget },
  );
}

/** Forgets the tab's worlds (all sessions), so the next call makes a fresh one. */
export function forgetIsolatedWorld(tabId: number, sessionId?: string): void {
  if (sessionId !== undefined) {
    const key = `${tabId}|${sessionId}`;
    for (const cached of [...worlds.keys()])
      if (cached === key || cached.startsWith(`${key}|`)) worlds.delete(cached);
    for (const cached of [...maskedWorlds.keys()])
      if (cached === `masked:${key}` || cached.startsWith(`masked:${key}|`))
        maskedWorlds.delete(cached);
    return;
  }
  for (const key of [...worlds.keys()]) if (key.startsWith(`${tabId}|`)) worlds.delete(key);
  for (const key of [...maskedWorlds.keys()])
    if (key.startsWith(`masked:${tabId}|`)) maskedWorlds.delete(key);
}

/** Runtime.evaluate in the tab's isolated world. Same params and answer as Runtime.evaluate. */
export async function evalIsolated<T = unknown>(
  debuggee: chrome.debugger.Debuggee,
  params: Record<string, unknown> & { expression: string },
  options?: SendOptions,
): Promise<T> {
  // A caller that already aimed at a context (a frame's own world) keeps it.
  if (params.contextId !== undefined) return send<T>(debuggee, "Runtime.evaluate", params, options);
  const key = worldKey(debuggee);
  const forget = () => {
    if (key !== undefined) worlds.delete(key);
  };
  return withContextRetry(
    async () => {
      const contextId = await isolatedContext(debuggee);
      const answer = (await send(
        debuggee,
        "Runtime.evaluate",
        { ...params, ...(contextId === undefined ? {} : { contextId }) },
        options,
      ).catch((error: unknown) => {
        if (isContextGone(error)) forget();
        throw error;
      })) as T & { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      // A context that died between lookup and use can also come back as an exception.
      const detail = answer?.exceptionDetails;
      if (detail && isContextGone(detail.exception?.description ?? detail.text ?? "")) {
        forget();
        throw new Error(detail.exception?.description ?? detail.text);
      }
      return answer;
    },
    { invalidate: forget },
  );
}

try {
  chrome.tabs?.onRemoved?.addListener((tabId) => forgetIsolatedWorld(tabId));
} catch {
  // Tests and workers without the tabs API keep the cache until it goes stale.
}

/**
 * DOM.resolveNode into the tab's isolated world, so Runtime.callFunctionOn on the answer runs
 * there. A node inside a same-process child frame belongs to that frame's document: Chrome still
 * hands back a wrapper in the top frame's world, but there `document` and `window` are the top
 * frame's, so a hit test or a style read would ask the wrong frame. Such a node is resolved
 * again in an isolated world of the frame that owns it (made the same way, cached per frame).
 * Falls back to the page's world only when no isolated world can take the node.
 */
export async function resolveNodeIsolated(
  debuggee: chrome.debugger.Debuggee,
  params: { backendNodeId?: number; nodeId?: number; objectGroup?: string },
  options?: SendOptions,
): Promise<{ object?: { objectId?: string } }> {
  const key = worldKey(debuggee);
  const resolveIn = (executionContextId: number | undefined) =>
    send(
      debuggee,
      "DOM.resolveNode",
      { ...params, ...(executionContextId === undefined ? {} : { executionContextId }) },
      options,
    ) as Promise<{ object?: { objectId?: string } }>;
  const resolve = async () => {
    const executionContextId = await isolatedContext(debuggee);
    if (executionContextId === undefined) return resolveIn(undefined);
    let top: { object?: { objectId?: string } } | undefined;
    try {
      top = await resolveIn(executionContextId);
    } catch (error) {
      if (isContextGone(error)) throw error;
    }
    if (top?.object?.objectId && (await ownDocument(debuggee, top.object.objectId))) return top;
    const inFrame = await resolveInChildFrame(debuggee, resolveIn);
    if (inFrame) {
      if (top?.object?.objectId) await release(debuggee, top.object.objectId);
      return inFrame;
    }
    // No child frame took it (or the check itself failed): keep what the top world gave.
    return top?.object?.objectId ? top : resolveIn(undefined);
  };
  return withContextRetry(resolve, {
    invalidate: () => {
      if (key === undefined) return;
      for (const cached of [...worlds.keys()])
        if (cached === key || cached.startsWith(`${key}|`)) worlds.delete(cached);
    },
  });
}

interface FrameTreeNode {
  frame?: { id?: string };
  childFrames?: FrameTreeNode[];
}

function childFrameIds(tree: FrameTreeNode | undefined, out: string[] = [], top = true): string[] {
  if (!tree) return out;
  if (!top && tree.frame?.id) out.push(tree.frame.id);
  for (const child of tree.childFrames ?? []) childFrameIds(child, out, false);
  return out;
}

async function frameWorld(
  debuggee: chrome.debugger.Debuggee,
  frameId: string,
): Promise<number | undefined> {
  const key = worldKey(debuggee);
  const cacheKey = key === undefined ? undefined : `${key}|${frameId}`;
  const make = () =>
    (
      send(
        debuggee,
        "Page.createIsolatedWorld",
        { frameId, worldName: ISOLATED_WORLD_NAME },
        { label: "isolatedWorld" },
      ) as Promise<{ executionContextId?: number }>
    )
      .then((made) =>
        typeof made?.executionContextId === "number" ? made.executionContextId : undefined,
      )
      .catch(() => undefined);
  if (cacheKey === undefined) return make();
  let world = worlds.get(cacheKey);
  if (!world) {
    world = make();
    worlds.set(cacheKey, world);
  }
  const contextId = await world;
  if (contextId === undefined && worlds.get(cacheKey) === world) worlds.delete(cacheKey);
  return contextId;
}

/** Tries the node in each child frame's isolated world; the first one that takes it answers. */
async function resolveInChildFrame(
  debuggee: chrome.debugger.Debuggee,
  resolveIn: (contextId: number | undefined) => Promise<{ object?: { objectId?: string } }>,
): Promise<{ object?: { objectId?: string } } | undefined> {
  const tree = (await send(debuggee, "Page.getFrameTree", undefined, {
    label: "isolatedWorld",
  }).catch(() => undefined)) as { frameTree?: FrameTreeNode } | undefined;
  for (const frameId of childFrameIds(tree?.frameTree)) {
    const contextId = await frameWorld(debuggee, frameId);
    if (contextId === undefined) continue;
    const answer = await resolveIn(contextId).catch(() => undefined);
    const objectId = answer?.object?.objectId;
    if (!objectId) continue;
    if (await ownDocument(debuggee, objectId)) return answer;
    await release(debuggee, objectId);
  }
  return undefined;
}

/** True when the node belongs to the document of the world its handle lives in. */
async function ownDocument(debuggee: chrome.debugger.Debuggee, objectId: string): Promise<boolean> {
  const answer = (await send(
    debuggee,
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration:
        "function () { return (this.nodeType === 9 ? this : this.ownerDocument) === document; }",
      returnByValue: true,
    },
    { label: "isolatedWorld", ms: 2_000 },
  ).catch(() => undefined)) as { result?: { value?: unknown } } | undefined;
  // A check that could not run says nothing against the node: keep the top world's answer.
  return answer?.result?.value !== false;
}

function release(debuggee: chrome.debugger.Debuggee, objectId: string): Promise<unknown> {
  return send(debuggee, "Runtime.releaseObject", { objectId }, { label: "isolatedWorld" }).catch(
    () => undefined,
  );
}
