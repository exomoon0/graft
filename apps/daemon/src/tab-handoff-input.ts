// Viewer input -> DevTools Protocol commands for one tab, as pure data. The viewer sends
// positions as fractions of the displayed frame (0..1 on each axis) plus the latest frame's
// page size, so a phone-sized viewer and a desktop viewer drive the same page coordinates.
// Command shapes mirror the ones the browser engine already uses for its own mouse, key and
// wheel steps: mousePressed carries buttons:1, mouseReleased buttons:0, a typed character is
// a keyDown with text, and a named key is keyDown/keyUp with its code and virtual key code.
//
// Paste has two viewer paths, both OS-independent where it matters: the viewer's paste
// event sends the clipboard text itself, mapped here to Input.insertText on the focused
// remote element (the reliable path, e.g. Mac viewer -> Linux tab), and a Meta/Ctrl+V key
// message maps to a rawKeyDown carrying its modifier bits plus the Blink editing command
// "paste". The shipped viewer sends a paste chord only via the paste event, never both,
// so one gesture inserts once. Pasted text is clipboard content: it is forwarded to the
// tab and nowhere else -- never logged, never echoed in an error or status message.

import {
  extractViewState,
  isCancelMessage,
  isDoneMessage,
  isPointInScope,
  isRevokeMessage,
  mapCropFractionToCss,
  type HandoffInputScope,
  type HandoffRect,
  type HandoffViewState,
} from "./handoff-focus.js";

export interface HandoffViewport {
  /** Frame width as reported (screencast deviceWidth); see deviceScaleFactor. */
  width: number;
  /** Frame height as reported (screencast deviceHeight); see deviceScaleFactor. */
  height: number;
  /**
   * Reported frame pixels per CSS pixel for this frame, when known. CDP mouse and
   * touch coordinates are CSS pixels, so a fraction of the reported frame size is
   * divided by this factor: at dsf 1.2 a 1536-wide frame maps like a 1280 CSS
   * viewport and clicks land on the element under the pointer instead of past it.
   * Absent means the reported size already is the CSS size (factor 1).
   */
  deviceScaleFactor?: number;
}

/** A usable frame-to-CSS scale factor, or undefined when the value cannot be trusted. */
export function saneDeviceScaleFactor(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 8
    ? value
    : undefined;
}

/** The layout viewport's CSS size from a Page.getLayoutMetrics result, when present. */
export function cssViewportOf(metrics: unknown): { width: number; height: number } | undefined {
  const root = recordOf(metrics);
  const layout = recordOf(root?.layoutViewport) ?? recordOf(root?.cssVisualViewport);
  const rawWidth = layout?.clientWidth;
  const rawHeight = layout?.clientHeight;
  const width = typeof rawWidth === "number" ? positive(rawWidth) : undefined;
  const height = typeof rawHeight === "number" ? positive(rawHeight) : undefined;
  return width && height ? { width, height } : undefined;
}

/**
 * Reads the layout viewport in CSS pixels through one DevTools command. Best-effort:
 * a tab that cannot answer yields undefined and the frame scale stays at its factor-1
 * default, so the cast itself is never blocked by the derivation.
 */
export async function cssViewportByMetrics(
  commandFn: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<{ width: number; height: number } | undefined> {
  try {
    return cssViewportOf(await commandFn("Page.getLayoutMetrics", {}));
  } catch {
    return undefined;
  }
}

/**
 * The input viewport for one cast frame: the reported frame size plus its scale factor.
 * The factor is an explicitly reported deviceScaleFactor when the browser sends one,
 * else the ratio of reported frame size to the layout viewport's CSS size (1 when the
 * reported size already is CSS pixels, the common case). A ratio whose axes disagree
 * wildly reads as unknown rather than mis-mapping every click.
 */
export function frameGeometry(
  width: number | undefined,
  height: number | undefined,
  reportedScale: unknown,
  cssViewport: { width: number; height: number } | undefined,
): HandoffViewport | undefined {
  if (!width || !height) return undefined;
  let scale = saneDeviceScaleFactor(reportedScale);
  if (!scale && cssViewport) {
    const byWidth = saneDeviceScaleFactor(width / cssViewport.width);
    const byHeight = saneDeviceScaleFactor(height / cssViewport.height);
    if (!(byWidth && byHeight && Math.abs(byWidth - byHeight) / byWidth > 0.05))
      scale = byWidth ?? byHeight;
  }
  return scale ? { width, height, deviceScaleFactor: scale } : { width, height };
}

export interface HandoffCdpCommand {
  method: string;
  params: Record<string, unknown>;
}

export interface HandoffInputFocusOptions {
  /** Authoritative widget crop rectangle in CSS pixels. */
  crop?: HandoffRect;
  /** Separate server-side input scope ("crop" blocks outside even if visually expanded). */
  inputScope?: HandoffInputScope;
}

const DEFAULT_VIEWPORT: HandoffViewport = { width: 1280, height: 720 };
const BUTTONS = new Set(["left", "middle", "right"]);

/** True when a viewer message asks to hand the tab back to the agent. */
export function isHandbackMessage(candidate: unknown): boolean {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    (candidate as { type?: unknown }).type === "handback"
  );
}

/**
 * One viewer message to the DevTools commands it means. Hand-back, done, and revoke messages
 * map to no commands (the relay acts on them itself). Anything malformed throws
 * INVALID_HANDOFF_INPUT; pointer/touch events outside a scoped crop throw HANDOFF_INPUT_OUT_OF_SCOPE.
 */
export function mapViewerInput(
  candidate: unknown,
  viewport: HandoffViewport = DEFAULT_VIEWPORT,
  focus?: HandoffInputFocusOptions,
): HandoffCdpCommand[] {
  const input = record(candidate);
  const type = input.type;
  if (
    type === "handback" ||
    isDoneMessage(input) ||
    isRevokeMessage(input) ||
    isCancelMessage(input)
  )
    return [];
  const view = extractViewState(input);
  if (type === "mouse") return mouse(input, viewport, focus, view);
  if (type === "key") return [key(input)];
  if (type === "paste") return paste(input);
  if (type === "touch") return touch(input, viewport, focus, view);
  throw invalid(`unknown type ${JSON.stringify(type)}`);
}

function mouse(
  input: Record<string, unknown>,
  viewport: HandoffViewport,
  focus?: HandoffInputFocusOptions,
  view?: HandoffViewState,
): HandoffCdpCommand[] {
  const { x, y } = point(input, viewport, focus, view);
  const action = actionOf(input, ["move", "down", "up", "wheel"]);
  if (action === "wheel") {
    return [
      command("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: numberOr(input.deltaX, 0),
        deltaY: numberOr(input.deltaY, 0),
      }),
    ];
  }
  if (action === "move") {
    // A drag move must carry the held-button bitmask (`buttons: 1` for the left button the
    // viewer pressed): a button-less mouseMoved reads as hover, so a press-hold-drag on a
    // slider or handle never engages. Absent `buttons` keeps the plain hover shape.
    const buttons = nonNegativeInt(input.buttons);
    return [
      command("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        ...(buttons !== undefined ? { buttons } : {}),
      }),
    ];
  }
  const button =
    typeof input.button === "string" && BUTTONS.has(input.button) ? input.button : "left";
  const clickCount = positiveInt(input.clickCount) ?? 1;
  const down = action === "down";
  return [
    command("Input.dispatchMouseEvent", {
      type: down ? "mousePressed" : "mouseReleased",
      x,
      y,
      button,
      clickCount,
      buttons: down ? 1 : 0,
    }),
  ];
}

interface KeyParts {
  action: string;
  name: string;
  text?: string;
  code?: string;
  modifiers?: number | undefined;
  virtual?: number | undefined;
}

function keyParts(input: Record<string, unknown>): KeyParts {
  const action = actionOf(input, ["down", "up"]);
  const text = typeof input.text === "string" && input.text ? input.text : undefined;
  const name = typeof input.key === "string" && input.key ? input.key : (text ?? "");
  if (!name) throw invalid("key input needs a key or text");
  const code = typeof input.code === "string" && input.code ? input.code : undefined;
  return {
    action,
    name,
    ...(text ? { text } : {}),
    ...(code ? { code } : {}),
    modifiers: modifiersOf(input),
    virtual: virtualKeyCode(name, code),
  };
}

/**
 * The DevTools modifier bit field for a viewer key message: the `modifiers` bitmask the
 * viewer sends (Alt=1, Ctrl=2, Meta/Command=4, Shift=8), or the same bits built from
 * boolean fields when a client sends those instead. Undefined when no modifier is held,
 * so unmodified keys keep their modifier-free shape.
 */
const MODIFIER_FIELDS: ReadonlyArray<readonly [readonly string[], number]> = [
  [["alt", "altKey"], 1],
  [["ctrl", "control", "ctrlKey"], 2],
  [["meta", "metaKey", "command"], 4],
  [["shift", "shiftKey"], 8],
];

function modifiersOf(input: Record<string, unknown>): number | undefined {
  const bitmask = nonNegativeInt(input.modifiers);
  if (bitmask !== undefined) return bitmask > 0 ? bitmask : undefined;
  let bits = 0;
  for (const [names, bit] of MODIFIER_FIELDS)
    if (names.some((name) => input[name] === true)) bits |= bit;
  return bits > 0 ? bits : undefined;
}

/** True for a Meta/Ctrl+V key press: the paste chord, whatever the viewer's OS. */
function isPasteChord(parts: KeyParts): boolean {
  return (
    parts.action === "down" &&
    ((parts.modifiers ?? 0) & 0b0110) !== 0 &&
    (parts.name.toLowerCase() === "v" || parts.code === "KeyV")
  );
}

/**
 * A viewer paste message -> Input.insertText on the focused remote element. The text is
 * the viewer's clipboard content: forwarded to the tab only, never logged and never put
 * in an error message. An empty paste inserts nothing.
 */
function paste(input: Record<string, unknown>): HandoffCdpCommand[] {
  if (typeof input.text !== "string") throw invalid("paste input needs text");
  if (!input.text) return [];
  return [command("Input.insertText", { text: input.text })];
}

function key(input: Record<string, unknown>): HandoffCdpCommand {
  const parts = keyParts(input);
  const base: Record<string, unknown> = {
    key: parts.name,
    ...(parts.code ? { code: parts.code } : {}),
    ...(parts.virtual !== undefined ? { windowsVirtualKeyCode: parts.virtual } : {}),
    ...(parts.modifiers !== undefined ? { modifiers: parts.modifiers } : {}),
  };
  // The paste chord carries no text of its own: as a rawKeyDown with its modifier bits
  // and the Blink "paste" editing command, the remote tab runs its own paste instead of
  // receiving a bare "v" that inserts nothing. (The shipped viewer sends the clipboard
  // text itself via Input.insertText and does not also forward this chord.)
  if (isPasteChord(parts))
    return command("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      ...base,
      windowsVirtualKeyCode: parts.virtual ?? 86,
      commands: ["paste"],
    });
  if (parts.action === "down" && parts.text)
    return command("Input.dispatchKeyEvent", {
      type: "keyDown",
      ...base,
      text: parts.text,
      unmodifiedText: parts.text,
    });
  return command("Input.dispatchKeyEvent", {
    type: parts.action === "down" ? "keyDown" : "keyUp",
    ...base,
  });
}

const TOUCH_TYPES = {
  start: "touchStart",
  move: "touchMove",
  end: "touchEnd",
  cancel: "touchCancel",
} as const;

function touch(
  input: Record<string, unknown>,
  viewport: HandoffViewport,
  focus?: HandoffInputFocusOptions,
  view?: HandoffViewState,
): HandoffCdpCommand[] {
  const action = actionOf(input, Object.keys(TOUCH_TYPES));
  const points = input.points;
  if (!Array.isArray(points)) throw invalid("touch input needs a points array");
  if (points.length > 10) throw invalid("touch input carries at most 10 points");
  const touchPoints = points.map((pointValue, index) => {
    const rec = record(pointValue);
    const { x, y } = point(rec, viewport, focus, view);
    return { x, y, id: nonNegativeInt(rec.id) ?? index };
  });
  return [
    command("Input.dispatchTouchEvent", {
      type: TOUCH_TYPES[action as keyof typeof TOUCH_TYPES],
      touchPoints,
    }),
  ];
}

/** The virtual key code for a key name or DevTools code, when one is known. */
export function virtualKeyCode(key: string, code?: string): number | undefined {
  const named: Record<string, number> = {
    Enter: 13,
    Escape: 27,
    Backspace: 8,
    Tab: 9,
    Delete: 46,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    " ": 32,
    Spacebar: 32,
  };
  if (named[key] !== undefined) return named[key];
  const fromCode = /^Key([A-Z])$/.exec(code ?? "") ?? /^Digit([0-9])$/.exec(code ?? "");
  const letter = fromCode?.[1];
  if (letter) return letter.charCodeAt(0);
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  return undefined;
}

function point(
  input: Record<string, unknown>,
  viewport: HandoffViewport,
  focus?: HandoffInputFocusOptions,
  view?: HandoffViewState,
): { x: number; y: number } {
  const width = positive(viewport.width) ?? DEFAULT_VIEWPORT.width;
  const height = positive(viewport.height) ?? DEFAULT_VIEWPORT.height;
  // CDP input coordinates are CSS pixels. When the reported frame size is in device
  // pixels (dsf != 1), the CSS size is the reported size divided by the scale factor;
  // without the divide every click overshoots by that factor. Fractions are
  // dimensionless, so the viewer's painted-rect mapping is unaffected.
  const scale = saneDeviceScaleFactor(viewport.deviceScaleFactor) ?? 1;
  const cssWidth = width / scale;
  const cssHeight = height / scale;
  const fx = clamp01(input.fx);
  const fy = clamp01(input.fy);
  const coords = focus?.crop
    ? mapCropFractionToCss(fx, fy, { width: cssWidth, height: cssHeight }, focus.crop, view)
    : { x: Math.round(fx * cssWidth), y: Math.round(fy * cssHeight) };
  if (focus?.inputScope === "crop" && focus.crop && !isPointInScope(coords.x, coords.y, focus.crop))
    throw new Error("HANDOFF_INPUT_OUT_OF_SCOPE: pointer input is outside the focused widget");
  return coords;
}

const clamp01 = (value: unknown): number => {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) throw invalid("a position fraction must be a number");
  return Math.min(1, Math.max(0, number));
};

const positive = (value: number): number | undefined =>
  Number.isFinite(value) && value > 0 ? value : undefined;
const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

function actionOf(input: Record<string, unknown>, allowed: string[]): string {
  const action = input.action;
  if (typeof action !== "string" || !allowed.includes(action)) {
    throw invalid(`action must be one of ${allowed.join(", ")}`);
  }
  return action;
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

function record(candidate: unknown): Record<string, unknown> {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
    throw invalid("input must be an object");
  return candidate as Record<string, unknown>;
}

const command = (method: string, params: Record<string, unknown>): HandoffCdpCommand => ({
  method,
  params,
});

const invalid = (detail: string): Error => new Error(`INVALID_HANDOFF_INPUT: ${detail}`);
