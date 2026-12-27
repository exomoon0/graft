import type { BrowserExecutorRequest } from "@browserkit/protocol";
import { send } from "./cdp/send.js";
import { showAgentCursor } from "./native-browser-cursor.js";
import { pointerButtonBits, pointerPress } from "./native-browser-debugger.js";
import { dragPath, humanMouse } from "./native-browser-human-input.js";
import {
  DRAG_DEFAULT_STEPS,
  dragEnds,
  dragWaypoints,
  sampleDragPath,
  type DragPoint,
} from "./observe/drag-path.js";
import { withFocusEmulation } from "./native-browser-session.js";

type PointerStep = Extract<BrowserExecutorRequest["step"], { op: "pointer" }>;
type MouseSend = (
  type: string,
  x: number,
  y: number,
  extra?: Record<string, unknown>,
) => Promise<unknown>;

/** A coordinate click, double-click, hover or drag, with the step's button and modifiers. */
export async function dispatchPointer(
  debuggee: chrome.debugger.Debuggee,
  step: PointerStep,
): Promise<unknown> {
  const held = heldModifiers(step);
  const mouse: MouseSend = async (type, x, y, extra = {}) => {
    const params = await humanMouse(debuggee, type, { x, y, ...extra });
    return send(
      debuggee,
      "Input.dispatchMouseEvent",
      { type, ...params },
      { label: "executeInteraction" },
    );
  };
  if (step.action === "drag") {
    const waypoints = dragWaypoints(step);
    const end = waypoints ? waypoints.at(-1) : undefined;
    if (end)
      showAgentCursor(debuggee, end.x, end.y, false, {
        from: { x: step.x, y: step.y },
      });
    else showAgentCursor(debuggee, step.x, step.y, false);
  } else {
    const isPress = step.action !== "hover";
    showAgentCursor(debuggee, step.x, step.y, isPress, isPress ? { place: true } : {});
  }
  // The whole gesture, including its landing move, runs while the tab is focus-emulated.
  // On macOS an Input.dispatchMouseEvent sent after a previous click turned focus emulation off
  // is never answered: the browser waits for the window to be key. Keeping the move inside the
  // same focus window as the press makes every click, hover and drag independent of tab focus.
  return withFocusEmulation(debuggee.tabId, async () => {
    await mouse("mouseMoved", step.x, step.y, held);
    if (step.action === "hover") return { hovered: true };
    return pressPointer(debuggee, step, mouse);
  });
}

function heldModifiers(step: {
  modifiers?: readonly string[] | undefined;
}): Record<string, unknown> {
  const modifiers = pointerPress(step).modifiers;
  return modifiers ? { modifiers } : {};
}

async function pressPointer(
  debuggee: chrome.debugger.Debuggee,
  step: PointerStep,
  mouse: MouseSend,
): Promise<unknown> {
  const held = heldModifiers(step);
  if (step.action === "drag") return dragPointer(debuggee, step, mouse, held);
  const button = pointerPress(step).button ?? "left";
  const down = pointerButtonBits[button];
  const count = step.action === "doubleClick" ? 2 : 1;
  for (let click = 1; click <= count; click++) {
    await mouse("mousePressed", step.x, step.y, {
      button,
      buttons: down,
      clickCount: click,
      ...held,
    });
    await mouse("mouseReleased", step.x, step.y, {
      button,
      buttons: 0,
      clickCount: click,
      ...held,
    });
  }
  return { clicked: true };
}

type DragData = Record<string, unknown>;

/** Collects the drag data Chrome hands back when it intercepts a native HTML5 drag on the tab. */
function watchDragIntercept(tabId: number | undefined): {
  data: () => DragData | undefined;
  stop: () => void;
} {
  let captured: DragData | undefined;
  const onEvent = chrome.debugger.onEvent as typeof chrome.debugger.onEvent | undefined;
  const listener = (source: chrome.debugger.Debuggee, method: string, params?: object): void => {
    if (source.tabId !== tabId || method !== "Input.dragIntercepted") return;
    captured = (params as { data?: DragData } | undefined)?.data ?? {};
  };
  onEvent?.addListener(listener);
  return { data: () => captured, stop: () => onEvent?.removeListener(listener) };
}

async function setInterceptDrags(
  debuggee: chrome.debugger.Debuggee,
  enabled: boolean,
): Promise<boolean> {
  try {
    await send(debuggee, "Input.setInterceptDrags", { enabled }, { label: "executeInteraction" });
    return true;
  } catch {
    return false;
  }
}

/** Replays an intercepted HTML5 drag onto the target; false when Chrome refuses the drop. */
async function replayDrop(
  debuggee: chrome.debugger.Debuggee,
  at: DragPoint,
  data: DragData,
): Promise<boolean> {
  try {
    for (const type of ["dragEnter", "dragOver", "drop"])
      await send(
        debuggee,
        "Input.dispatchDragEvent",
        { type, x: at.x, y: at.y, data },
        { label: "executeInteraction" },
      );
    return true;
  } catch {
    return false;
  }
}

/**
 * Press, travel and release. With drag interception on, a native HTML5 drag (draggable=true)
 * hands its data back instead of starting an OS drag the synthetic mouse can never finish, and
 * the drop is replayed at the target; pointer-only drags (no intercept) finish on the mouse path.
 * A waypoint list (a curved slider, a drawing, a route around a drop zone) is sampled into the
 * moves between its points; a plain start→end drag keeps the eased curve it always had.
 */
async function dragPointer(
  debuggee: chrome.debugger.Debuggee,
  step: PointerStep,
  mouse: MouseSend,
  held: Record<string, unknown>,
): Promise<{ dragged: boolean; html5: boolean }> {
  const waypoints = dragWaypoints(step);
  const ends = waypoints ? dragEnds(waypoints) : undefined;
  if (!waypoints || !ends) throw new Error("INVALID_TARGET");
  const watch = watchDragIntercept(debuggee.tabId);
  const intercepting = await setInterceptDrags(debuggee, true);
  let dropped: boolean | undefined;
  const steps = step.steps ?? (waypoints.length > 2 ? DRAG_DEFAULT_STEPS : undefined);
  // A plain start→end drag keeps its eased, slightly bent curve; named waypoints are walked.
  const moves =
    step.path && step.path.length >= 2
      ? sampleDragPath(waypoints, steps ?? DRAG_DEFAULT_STEPS)
      : dragPath(ends.from, ends.to);
  try {
    await mouse("mousePressed", ends.from.x, ends.from.y, {
      button: "left",
      buttons: 1,
      clickCount: 1,
      ...held,
    });
    try {
      // A curved, slightly jittered path: a straight evenly spaced line is a synthetic tell, and
      // drop targets that track pointermove need intermediate points to register a hover.
      for (const point of moves)
        await mouse("mouseMoved", point.x, point.y, { button: "left", buttons: 1, ...held });
      const data = watch.data();
      if (data) dropped = await replayDrop(debuggee, ends.to, data);
    } finally {
      await mouse("mouseReleased", ends.to.x, ends.to.y, {
        button: "left",
        buttons: 0,
        clickCount: 1,
        ...held,
      });
    }
  } finally {
    watch.stop();
    if (intercepting) await setInterceptDrags(debuggee, false);
  }
  return { dragged: dropped ?? true, html5: dropped !== undefined };
}
