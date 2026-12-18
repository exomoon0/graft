// The loopback CDP fallback for a blocked tab. When another extension's chrome-extension://
// frame makes Chrome refuse chrome.debugger.attach (a password manager's popup on a login page,
// a stray background frame after a SPA navigation), every debugger-travelling command can still
// run over the browser's own DevTools endpoint -- but no in-browser context may open that
// socket (the DevTools endpoint rejects their Origin). A Node process can: the local runtime
// (the daemon, or a bridge with a browser endpoint) holds the raw loopback WebSocket and runs
// one command at a time against the page target, attached and detached around it. Only managed
// profiles launched with --remote-debugging-port have that endpoint; a stock everyday Chrome
// reports no fallback, so the engine stays honest and hands the step to the user instead.

import { toRealm } from "./code-realm-link.js";

const LOOPBACK_OP_KIND = "loopbackCdp";
const PROBE_MS = 5_000;
const COMMAND_MS = 30_000;

/** tabId → the raw CDP target id the daemon attached the fallback to. */
const targets = new Map<number, string>();

/** The page target id for a tab, from chrome.debugger.getTargets (no attach needed). */
export async function loopbackTargetId(tabId: number): Promise<string | undefined> {
  const list = (await chrome.debugger
    ?.getTargets()
    .catch(() => [] as chrome.debugger.TargetInfo[])) as chrome.debugger.TargetInfo[];
  const match = (list ?? []).find(
    (target) => target.tabId === tabId && target.type === "page" && target.attached !== true,
  );
  return match?.id ?? (list ?? []).find((target) => target.tabId === tabId)?.id;
}

/** Whether this tab's commands run over the loopback fallback right now. */
export function loopbackActive(tabId: number): boolean {
  return targets.has(tabId);
}

/** Marks a tab as running over the fallback, after a successful probe. */
export function enterLoopback(tabId: number, targetId: string): void {
  targets.set(tabId, targetId);
}

/** Drops the fallback for a tab (released, closed, or a normal attach working again). */
export function leaveLoopback(tabId: number): void {
  const targetId = targets.get(tabId);
  targets.delete(tabId);
  if (!targetId) return;
  // Best-effort release so the local runtime closes its raw CDP socket now, not only on idle.
  void toRealm({ kind: LOOPBACK_OP_KIND, action: "release", tabId, targetId }, 2_000).catch(
    () => undefined,
  );
}

/**
 * Probes whether the local runtime has a loopback CDP endpoint for this browser profile and the
 * tab's target is reachable on it. Enters loopback mode for the tab when it does; resolves false
 * (never throws) when there is none -- a stock everyday Chrome, or a runtime without a handler.
 */
export async function useLoopback(tabId: number): Promise<boolean> {
  if (targets.has(tabId)) return true;
  if (!chrome.debugger?.getTargets) return false;
  const targetId = await loopbackTargetId(tabId).catch(() => undefined);
  if (!targetId) return false;
  try {
    const value = (await toRealm(
      { kind: LOOPBACK_OP_KIND, action: "probe", tabId, targetId },
      PROBE_MS,
    )) as { available?: unknown } | undefined;
    if (value?.available === true) {
      targets.set(tabId, targetId);
      return true;
    }
  } catch {
    // No handler, no managed port or the endpoint is down: report unavailable, never throw.
  }
  return false;
}

/** One CDP command through the local runtime's raw loopback connection. */
export async function loopbackCommand(
  tabId: number,
  method: string,
  params?: object,
): Promise<unknown> {
  const targetId = targets.get(tabId);
  if (!targetId)
    throw new Error("LOOPBACK_CDP_UNAVAILABLE: no loopback debugging endpoint for this tab");
  const value = (await toRealm(
    { kind: LOOPBACK_OP_KIND, action: "command", tabId, targetId, method, params },
    COMMAND_MS,
  )) as { result?: unknown } | undefined;
  return value?.result ?? {};
}

/** A real click through the fallback: the same Input.dispatchMouseEvent triple the engine sends. */
export async function loopbackClick(tabId: number, point: { x: number; y: number }): Promise<void> {
  await loopbackCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    ...point,
  }).catch(() => undefined);
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await loopbackCommand(tabId, "Input.dispatchMouseEvent", {
      type,
      ...point,
      button: "left",
      clickCount: 1,
    });
}
