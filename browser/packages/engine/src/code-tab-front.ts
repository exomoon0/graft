import { withLock } from "./native-browser-scheduler.js";
import { mayBringToFront, type FocusPolicy } from "./native-browser-focus.js";
import { announceForeground, type FocusReason } from "./native-browser-focus-notice.js";

/** The parts of the chrome APIs page.bringToFront() uses, so tests can pass their own. */
export interface FrontApi {
  tabs: Pick<typeof chrome.tabs, "get" | "update">;
  tabGroups?: Pick<typeof chrome.tabGroups, "get" | "update">;
  windows?: Pick<typeof chrome.windows, "update">;
  /** Optional: reads the tab's visibilityState before the switch, when cheaply readable. */
  scripting?: Pick<typeof chrome.scripting, "executeScript">;
}

export interface FrontResult {
  tabId: number;
  windowId: number;
  /** False only when background mode held this request back instead of focusing the tab. */
  active: boolean;
  expanded: boolean;
  /** Background mode kept the tab where it was; the caller asked for no focus, so nothing failed. */
  heldInBackground?: boolean;
  /** The tab's visibilityState before the switch, when it could be read without extra machinery. */
  previousVisibilityState?: string;
}

function visibilityStateOf(): string {
  return document.visibilityState;
}

/** The tab's current visibilityState, or undefined when the tab cannot be asked cheaply. */
async function readVisibilityState(api: FrontApi, tabId: number): Promise<string | undefined> {
  try {
    if (!api.scripting?.executeScript) return undefined;
    const frames = await api.scripting
      .executeScript({ target: { tabId }, world: "ISOLATED", func: visibilityStateOf })
      .catch(() => undefined);
    const value = frames?.[0]?.result;
    return typeof value === "string" && value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The tab id a page.bringToFront() request names: its bound target, or a bare tabId. */
function frontTabId(request: object): number {
  const { target, tabId } = request as { target?: unknown; tabId?: unknown };
  const fromTarget =
    target && typeof target === "object" ? (target as { tabId?: unknown }).tabId : target;
  const id = Number(fromTarget ?? tabId);
  if (!Number.isSafeInteger(id) || id < 0)
    throw new Error(
      "INVALID_TARGET: page.bringToFront needs a page from browser.openTab or browser.tabs()",
    );
  return id;
}

/**
 * page.bringToFront(): the person sees that tab. Its agent group is opened if it was folded away,
 * the tab becomes the active one and its window comes forward. Groups fold away again by
 * themselves once the person leaves the tab (native-browser-group-placement.ts).
 * In background mode a normal run's request is held back instead: the tab stays put and the
 * result says so, so a background run never yanks Chrome to the front. Callers pass the
 * current policy; with none given the call itself is the explicit request and it fronts.
 * The one opt-in past the hold is a request that itself carries `bringToFront: true`: the
 * caller is asking for this one switch (a sign-in whose password manager only offers
 * autofill on a visible tab), so it fronts even in background mode. Nothing else is read
 * as that ask: the flag must be exactly true, and no other path sets it implicitly.
 * A switch that does happen paints a banner in the tab first, so it is never silent.
 */
export async function bringTabToFront(
  request: object,
  api: FrontApi = chrome as unknown as FrontApi,
  policy?: FocusPolicy,
): Promise<FrontResult> {
  const tabId = frontTabId(request);
  const tab = await api.tabs.get(tabId).catch(() => undefined);
  if (!tab) throw new Error(`TARGET_LOST: tab ${tabId} is closed`);
  const windowId = tab.windowId;
  const optedIn = (request as { bringToFront?: unknown }).bringToFront === true;
  if (policy && !mayBringToFront(policy) && !optedIn)
    return { tabId, windowId, active: false, expanded: false, heldInBackground: true };
  const previousVisibilityState = await readVisibilityState(api, tabId);
  const seen = previousVisibilityState ? { previousVisibilityState } : {};
  // A switch that happens is never silent: say why before the tab comes forward.
  const reason: FocusReason = policy?.agentInFront ? "work-in-front" : "explicit";
  await announceForeground(tabId, reason);
  return withLock(`window:${windowId}`, async () => {
    let expanded = false;
    const groupId = tab.groupId ?? -1;
    if (groupId >= 0 && api.tabGroups) {
      const group = await api.tabGroups.get(groupId).catch(() => undefined);
      if (group?.collapsed) {
        await api.tabGroups.update(groupId, { collapsed: false }).catch(() => undefined);
        expanded = true;
      }
    }
    await api.tabs.update(tabId, { active: true });
    await api.windows?.update(windowId, { focused: true }).catch(() => undefined);
    return { tabId, windowId, active: true, expanded, ...seen };
  });
}
