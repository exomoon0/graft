// The cursor's host is a plain, unlabelled element with a closed shadow root. Page scripts cannot
// select it (no id, class or marker attribute) and cannot read inside the shadow root. The
// painter and the orb share the extension's isolated world, and state crosses between them on an
// EventTarget that lives only in that world: nothing is dispatched on the page's window.

export const CURSOR_STATE_EVENT = "cursor-overlay-state";
export const CURSOR_COMMAND_EVENT = "cursor-overlay-command";
/** The painter hands its working caption to the extension overlay when that overlay owns the pill. */
export const CURSOR_CAPTION_EVENT = "cursor-overlay-caption";
/**
 * The extension overlay says whether it is showing the run's working pill right now (detail:
 * `{ owns: boolean }`). The painter hides its own pill only while the overlay owns it, so there is
 * always exactly one pill beside the agent's cursor, never two and never none.
 */
export const CURSOR_PILL_OWNER_EVENT = "cursor-overlay-pill-owner";

/**
 * The engine's hand-off ask, handed to the extension overlay instead of a second card on the page
 * (detail: a `HandoffIslandRequest`, or `{ clear: true }` when the engine ends the hand-off). The
 * ask script runs in this same isolated world and reads `overlayTakesHandoff` off the bus: the
 * event name and flag are repeated there because that function is serialised on its own.
 */
export const CURSOR_HANDOFF_EVENT = "cursor-overlay-handoff";

export interface HandoffIslandRequest {
  tabId: number;
  message?: string;
  /** Names the confirm button after the commitment ("Pay $42.10") instead of "I'm done". */
  confirm?: string;
  /** Explicit choices rendered as buttons on the same card instead of a typed answer. */
  choices?: string[];
  point?: { x: number; y: number };
  box?: { x: number; y: number; width: number; height: number };
}

export interface CursorBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CursorSurfaceState {
  present: boolean;
  point?: { x: number; y: number };
  controls?: { tr: CursorBox | null; stop: CursorBox | null };
}

export interface CursorSurfaceCommand {
  x: number;
  y: number;
  place?: boolean;
  release?: boolean;
}

/** The isolated-world bus the painter and the orb share; the page's window never sees it. */
export function cursorBus(): EventTarget {
  const scope = globalThis as { __cursorBus?: EventTarget };
  return (scope.__cursorBus ??= new EventTarget());
}

/**
 * The overlay takes or hands back the working pill. Kept on the bus as well, so a painter host
 * created later (after a navigation) starts with the right owner.
 */
export function setOverlayOwnsPill(owns: boolean): void {
  const bus = cursorBus() as EventTarget & { overlayOwnsPill?: boolean };
  if (bus.overlayOwnsPill === owns) return;
  bus.overlayOwnsPill = owns;
  bus.dispatchEvent(new CustomEvent(CURSOR_PILL_OWNER_EVENT, { detail: { owns } }));
}

/**
 * The overlay says it is mounted and will show the hand-off itself, morphing its own island into
 * the ask. While false, the engine draws its standalone card (headless runs, frames without it).
 */
export function setOverlayTakesHandoff(on: boolean): void {
  (cursorBus() as EventTarget & { overlayTakesHandoff?: boolean }).overlayTakesHandoff = on;
}

/**
 * Whether a child of <html> is the cursor's host, judged from any world by its fixed inline style
 * (expandos set by the isolated-world painter are invisible to other worlds).
 */
export const CURSOR_HOST_TEST =
  'n.style.zIndex === "2147483647" && n.style.contain === "strict" && n.style.position === "fixed"';

/** Finds the painter's host from the world it was painted in. */
export function findCursorSurface(): HTMLElement | undefined {
  const parent = document.documentElement || document.body;
  if (!parent) return undefined;
  for (const child of Array.from(parent.children)) {
    if ((child as HTMLElement & { __cursorSurface?: boolean }).__cursorSurface)
      return child as HTMLElement;
  }
  return undefined;
}
