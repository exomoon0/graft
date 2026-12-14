// The visible agent cursor and its caption, for the user watching the agent work. Purely
// cosmetic: every update is sent without awaiting, never fails or delays an action, ignores
// pointer input and stays out of the accessibility tree. Animation runs inside the page, so the
// agent moves on while the cursor is still gliding. The painter runs in the extension's isolated
// world (chrome.scripting), never through a CDP evaluation in the page's own world: page scripts
// cannot read its host's expandos, its state or its bus, and no Runtime call is made per frame.
import type { HandoffMeta } from "@browserkit/protocol";
import { CURSOR_SCRIPT_FILE } from "./cursor-page.js";
import { BADGE_FALLBACK, CURSOR_MARK, CURSOR_TOKEN_CSS, NEUTRAL_GLOW } from "./cursor-mark.js";
import { engineConfig } from "./engine-config.js";
import { engineDebug } from "./native-debug-log.js";
import { followReplacement } from "./native-browser-replaced.js";
import { browserSessionTabs } from "./native-browser-session.js";
import { onEngineInstall } from "./native-engine-install.js";
export interface CursorUpdate {
  x?: number;
  y?: number;
  /** Click: press the cursor down and ripple. */
  press?: boolean;
  /** I-beam over editable fields. */
  text?: boolean;
  /** Drag: draw a trail from here to x, y. */
  from?: { x: number; y: number };
  /** Caption pill shown beside the cursor. */
  caption?: string;
  /** Reveal the caption letter by letter (visible typing). */
  typing?: boolean;
  /** Skip if another caption appeared in the last moment (reads must not hide actions). */
  soft?: boolean;
  /** Dim the page around a target rectangle (viewport coordinates). */
  spotlight?: { x: number; y: number; width: number; height: number };
  hideSpotlight?: boolean;
  /** A label anchored to a target rectangle. */
  callout?: {
    x: number;
    y: number;
    width?: number;
    height?: number;
    label: string;
    detail?: string;
  };
  /** Show keys being pressed for a moment. */
  keys?: string[];
  /** Caption is an obvious action (click/type): hide it after ~2 s instead of keeping it. */
  transient?: boolean;
  /** Edge glow around a tab an agent drives. */
  glow?: boolean;
  /** The user has control: dim the glow and stop its pulse. */
  glowDim?: boolean;
  /** Create the overlay for the glow without showing the cursor yet. */
  glowOnly?: boolean;
  /** CSS colour for the glow (hex or rgb()). */
  glowColor?: string;
  /** Initial viewport position when the overlay is recreated after a navigation. */
  start?: { x: number; y: number };
  /** The agent waits for the user: the cursor points (spotlight), no glow, the message as caption.
   * The waiting colours are the active colours; only the words and the spotlight say it waits. */
  needs?: string | null;
  /** When the hand-off began, so the cursor box shows the wait without its own clock. */
  needsStartedAt?: number | null;
  /** Why the agent waits: a sign-in or check in the way, or a cliff edge (a commitment to approve). */
  needsKind?: string | null;
  /** The commitment a cliff-edge hand-off waits for, in words ("Pay $42.10"). */
  needsAction?: string | null;
  /** The tab is being recorded with the cursor: show only the cursor, nothing else of ours. */
  clean?: boolean;
  /** Summoned cursor: remember this point. Ignored while the agent is already driving it. */
  summon?: boolean;
  /** Jump to x, y instead of gliding (a drag). */
  place?: boolean;
  /** The agent let go: a summoned cursor may glide home. */
  release?: boolean;
  /**
   * The tab the agent drives loaded a new document: show the cursor at `start` with its pill at
   * once (taking over a summoned cursor), instead of waiting for the agent's next step.
   */
  resume?: boolean;
}

/** Where the agent's cursor last was in a tab it drives, and what its pill last said. */
interface Driving {
  x: number;
  y: number;
  caption?: string;
  transient?: boolean;
}
const driving = new Map<number, Driving>();
/** Tabs whose glow was painted for live work. A later navigation may repaint only these, so a
 * tab the run has let go of never grows a fresh glow host on its next load. */
const glowTabs = new Set<number>();

/** What a driven tab's cursor last showed (for tests and the resume paint). */
export function drivingCursor(tabId: number): Driving | undefined {
  return driving.get(tabId);
}

function noteDriving(tabId: number | undefined, update: Partial<Driving>): void {
  if (tabId === undefined) return;
  const prior = driving.get(tabId);
  const x = update.x ?? prior?.x;
  const y = update.y ?? prior?.y;
  if (x === undefined || y === undefined) return;
  const caption = update.caption ?? prior?.caption;
  driving.set(tabId, {
    x,
    y,
    ...(caption ? { caption } : {}),
    ...((update.caption ? update.transient : prior?.transient) ? { transient: true } : {}),
  });
}

/**
 * The cursor and pill for a driven tab whose page just (re)loaded: at the agent's last point,
 * saying what it last said. Undefined for a tab the agent has not pointed in yet.
 */
export function resumeUpdate(tabId: number): CursorUpdate | undefined {
  const last = driving.get(tabId);
  if (!last) return undefined;
  return {
    resume: true,
    start: { x: last.x, y: last.y },
    caption: last.caption ?? "Working",
    soft: true,
    ...(last.transient ? { transient: true } : {}),
  };
}

export function showAgentCursor(
  debuggee: chrome.debugger.Debuggee,
  x: number,
  y: number,
  press = false,
  extra: Omit<CursorUpdate, "x" | "y" | "press"> = {},
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const tabId = debuggee.tabId;
  const prior = tabId === undefined ? undefined : lastPositions.get(tabId);
  updateAgentCursor(debuggee, {
    ...extra,
    ...(prior && extra.start === undefined ? { start: prior } : {}),
    x: Math.round(x),
    y: Math.round(y),
    press,
  });
  if (tabId !== undefined) lastPositions.set(tabId, { x: Math.round(x), y: Math.round(y) });
  noteDriving(tabId, {
    x: Math.round(x),
    y: Math.round(y),
    ...(extra.caption ? { caption: extra.caption, transient: extra.transient === true } : {}),
  });
}
const lastPositions = new Map<number, { x: number; y: number }>();
// A cursor paint is fire-and-forget. Removing the cursor bumps its tab's epoch, so a paint that
// was already in flight cannot bring the host back after the agent's turn ended.
const epochs = new Map<number, number>();
function cursorEpoch(tabId: number): number {
  return epochs.get(tabId) ?? 0;
}
onEngineInstall(() => {
  chrome.tabs.onRemoved.addListener((tabId) => {
    lastPositions.delete(tabId);
    driving.delete(tabId);
    glowTabs.delete(tabId);
    epochs.delete(tabId);
  });
});

/** A caption without moving the cursor, e.g. while reading or navigating. */
export function showAgentCaption(debuggee: chrome.debugger.Debuggee, caption: string): void {
  noteDriving(debuggee.tabId, { caption, transient: false });
  updateAgentCursor(debuggee, { caption, soft: true });
}

// Tabs being recorded on video: nothing of ours is drawn, or only the cursor when asked for.
const recording = new Map<number, { cursor: boolean; pill?: boolean }>();
/** cursor: Graft's cursor shows in the recording; pill: its pill, callouts and keys too (no glow). */
export function setTabRecording(
  tabId: number,
  state: { cursor: boolean; pill?: boolean } | undefined,
): void {
  if (state) recording.set(tabId, state);
  else recording.delete(tabId);
  if (state && !state.cursor) void removeAgentCursor(tabId);
  if (state?.cursor) updateAgentCursor({ tabId }, { glow: false });
}
export function tabRecording(tabId: number): { cursor: boolean; pill?: boolean } | undefined {
  return recording.get(tabId);
}

/** The toolbar dot on a tab an agent drives: the product colour, the same while it needs the user.
 * Extensions cannot mark the tab itself, so the dot sits on the toolbar icon of that tab. */
export async function showAgentBadge(tabId: number): Promise<void> {
  const glow = await engineConfig.agentGlowColor().catch(() => NEUTRAL_GLOW);
  const color = glow === NEUTRAL_GLOW ? BADGE_FALLBACK : glow;
  await chrome.action.setBadgeText({ tabId, text: " " }).catch(() => undefined);
  await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => undefined);
}
/** The agent waits for the user: the cursor points (spotlight) and says why, in active colours. */
export function showAgentNeeds(
  tabId: number,
  message: string | null,
  spotlight?: { x: number; y: number; width: number; height: number },
  meta: HandoffMeta = {},
  startedAt?: number,
): void {
  const point = spotlight
    ? {
        x: Math.round(spotlight.x + spotlight.width / 2),
        y: Math.round(spotlight.y + spotlight.height / 2),
      }
    : undefined;
  void showAgentBadge(tabId);
  updateAgentCursor(
    { tabId },
    {
      needs: message,
      needsStartedAt: message !== null ? (startedAt ?? null) : null,
      needsKind: message !== null ? (meta.kind ?? null) : null,
      needsAction: message !== null ? (meta.actionLabel ?? null) : null,
      ...(message !== null ? { glow: false } : { glow: true, hideSpotlight: true }),
      ...(spotlight && message !== null ? { spotlight, ...point } : {}),
    },
  );
}

/** The edge glow around a tab an agent drives; dimmed while the user has control. */
export async function showAgentGlow(tabId: number, dim = false): Promise<void> {
  const epoch = cursorEpoch(tabId);
  if (!(await engineConfig.agentGlow().catch(() => true))) return;
  const glowColor = await engineConfig.agentGlowColor().catch(() => NEUTRAL_GLOW);
  if (epoch !== cursorEpoch(tabId)) return;
  glowTabs.add(tabId);
  // A driven tab that loaded a new page gets its cursor and pill back at once, not on the next step.
  const resume = dim ? undefined : resumeUpdate(tabId);
  updateAgentCursor({ tabId }, { glow: true, glowDim: dim, glowOnly: true, glowColor, ...resume });
}

/** The glow repaint for a navigation commit: only a tab live work already glowed, or still
 * drives. After teardown a navigation paints nothing, instead of a fresh glow with no owner. */
export function resumeAgentGlow(tabId: number, dim = false): void {
  if (!glowTabs.has(tabId) && !driving.has(tabId)) return;
  void showAgentGlow(tabId, dim);
}

export function dimAgentGlow(tabId: number, dim: boolean): void {
  updateAgentCursor({ tabId }, { glowDim: dim });
}

export function hideAgentGlow(tabId: number): void {
  updateAgentCursor({ tabId }, { glow: false });
}

/** Dim the page around a target, e.g. for a write confirmation or a hand-off. */
export function showAgentSpotlight(
  debuggee: chrome.debugger.Debuggee,
  rect: { x: number; y: number; width: number; height: number },
): void {
  updateAgentCursor(debuggee, { spotlight: rect });
}

export function hideAgentSpotlight(debuggee: chrome.debugger.Debuggee): void {
  updateAgentCursor(debuggee, { hideSpotlight: true });
}

/** A label anchored to a target, with an optional second line. */
export function showAgentCallout(
  debuggee: chrome.debugger.Debuggee,
  rect: { x: number; y: number; width?: number; height?: number },
  label: string,
  detail?: string,
): void {
  updateAgentCursor(debuggee, {
    callout: { ...rect, label, ...(detail !== undefined ? { detail } : {}) },
  });
}

/** Show the keys being pressed for a moment. */
export function showAgentKeys(debuggee: chrome.debugger.Debuggee, keys: string[]): void {
  updateAgentCursor(debuggee, { keys });
}

function updateAgentCursor(debuggee: chrome.debugger.Debuggee, update: CursorUpdate): void {
  const recorded = debuggee.tabId === undefined ? undefined : recording.get(debuggee.tabId);
  if (recorded && !recorded.cursor) return;
  if (recorded)
    update = recorded.pill ? { ...update, glow: false } : { ...update, clean: true, glow: false };
  const tabId = debuggee.tabId;
  const epoch = tabId === undefined ? 0 : cursorEpoch(tabId);
  void engineConfig
    .hideAgentCursor()
    .catch(() => false)
    .then((hidden) => {
      if (tabId !== undefined && epoch !== cursorEpoch(tabId)) return undefined;
      return hidden || tabId === undefined ? undefined : paintIsolated(tabId, update, epoch);
    })
    .catch(() => undefined);
}

async function paintIsolated(tabId: number, update: CursorUpdate, epoch: number): Promise<void> {
  const target = { tabId, frameIds: [0] };
  const paint = () =>
    chrome.scripting.executeScript({
      target,
      world: "ISOLATED",
      func: callPainter,
      args: [update, CURSOR_TOKEN_CSS, CURSOR_MARK],
    });
  // Teardown bumps the epoch: a paint still loading the painter file must not land afterwards
  // and resurrect the host (cursor, glow and pill) on a tab the run has already let go of.
  const stale = () => epoch !== cursorEpoch(tabId);
  const [first] = await paint();
  if (first?.result === true || stale()) return;
  await chrome.scripting.executeScript({ target, world: "ISOLATED", files: [CURSOR_SCRIPT_FILE] });
  if (stale()) return;
  await paint();
}
function callPainter(update: object, css: string, mark: object): boolean {
  // Injected with chrome.scripting into the isolated world: no imports, only that world's globals.
  const scope = globalThis as { __cursorPaint?: (u: object, c: string, m: object) => void };
  if (!scope.__cursorPaint) return false;
  scope.__cursorPaint(update, css, mark);
  return true;
}

/** Fade out and remove the cursor in a session's tabs (all tabs without a session), e.g. once
 * the agent's turn is over. */
export async function clearAgentCursors(chatId?: string): Promise<void> {
  const tabs = browserSessionTabs(chatId);
  const settled = await Promise.allSettled(tabs.map((id) => removeAgentCursor(id)));
  settled.forEach((outcome, index) => {
    if (outcome.status === "rejected")
      engineDebug("cursor", "clear-failed", {
        tabId: tabs[index],
        error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      });
  });
}
export async function removeAgentCursor(tabId: number, immediate = false): Promise<void> {
  // A replacement tab (discard/prerender swap) carries the run now: rest both ids so the glow
  // and cursor painted on the standing-in tab cannot outlive the run under the old id.
  const targets = [...new Set([tabId, followReplacement(tabId)])];
  // A recording that asked for no cursor drops it. Otherwise a summoned cursor glides home.
  const drop = targets.some((id) => recording.get(id)?.cursor === false);
  for (const id of targets) {
    epochs.set(id, cursorEpoch(id) + 1);
    // The agent let go of this tab: a later page load there shows no cursor of the run.
    driving.delete(id);
    glowTabs.delete(id);
  }
  await Promise.allSettled(
    targets.map(async (id) => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: id },
          world: "ISOLATED",
          func: removeCursor,
          args: [drop, immediate],
        });
      } catch (error) {
        engineDebug("cursor", "remove-failed", {
          tabId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
}
function removeCursor(drop?: boolean, immediate?: boolean): void {
  // Injected with chrome.scripting into the isolated world the painter runs in: no imports.
  const parent = document.documentElement || document.body;
  let host: HTMLElement | undefined;
  for (const child of Array.from(parent.children)) {
    if ((child as HTMLElement & { __cursorSurface?: boolean }).__cursorSurface) {
      host = child as HTMLElement;
      break;
    }
  }
  const surface = host as (HTMLElement & { __s?: { summoned?: boolean } }) | undefined;
  if (!host || !surface) return;
  // Session release detaches right behind this: a hidden tab can freeze on detach before a
  // fade/glide timer runs, stranding the host in the frozen page. Take it out now, in-page.
  if (immediate) {
    host.remove();
    return;
  }
  if (!drop && surface.__s?.summoned) {
    // A summoned cursor glides home: a command on the isolated-world bus, never on the page's window.
    const scope = globalThis as { __cursorBus?: EventTarget };
    scope.__cursorBus?.dispatchEvent(
      new CustomEvent("cursor-overlay-command", { detail: { x: 0, y: 0, release: true } }),
    );
    return;
  }
  host.style.transition = "opacity 300ms ease";
  host.style.opacity = "0";
  setTimeout(() => host.remove(), 320);
}
