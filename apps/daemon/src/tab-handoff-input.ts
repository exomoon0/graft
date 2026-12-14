// Viewer input -> DevTools Protocol commands for one tab, as pure data. The viewer sends
// positions as fractions of the displayed frame (0..1 on each axis) plus the latest frame's
// page size, so a phone-sized viewer and a desktop viewer drive the same page coordinates.
// Command shapes mirror the ones the browser engine already uses for its own mouse, key and
// wheel steps: mousePressed carries buttons:1, mouseReleased buttons:0, a typed character is
// a keyDown with text, and a named key is keyDown/keyUp with its code and virtual key code.

export interface HandoffViewport {
  width: number;
  height: number;
}

export interface HandoffCdpCommand {
  method: string;
  params: Record<string, unknown>;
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
 * One viewer message to the DevTools commands it means. A hand-back message maps to no
 * commands (the relay acts on it itself). Anything malformed throws INVALID_HANDOFF_INPUT.
 */
export function mapViewerInput(
  candidate: unknown,
  viewport: HandoffViewport = DEFAULT_VIEWPORT,
): HandoffCdpCommand[] {
  const input = record(candidate);
  const type = input.type;
  if (type === "handback") return [];
  if (type === "mouse") return mouse(input, viewport);
  if (type === "key") return [key(input)];
  if (type === "touch") return touch(input, viewport);
  throw invalid(`unknown type ${JSON.stringify(type)}`);
}

function mouse(input: Record<string, unknown>, viewport: HandoffViewport): HandoffCdpCommand[] {
  const { x, y } = point(input, viewport);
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
  if (action === "move") return [command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })];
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
    modifiers: nonNegativeInt(input.modifiers),
    virtual: virtualKeyCode(name, code),
  };
}

function key(input: Record<string, unknown>): HandoffCdpCommand {
  const parts = keyParts(input);
  const base: Record<string, unknown> = {
    key: parts.name,
    ...(parts.code ? { code: parts.code } : {}),
    ...(parts.virtual !== undefined ? { windowsVirtualKeyCode: parts.virtual } : {}),
    ...(parts.modifiers !== undefined ? { modifiers: parts.modifiers } : {}),
  };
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

function touch(input: Record<string, unknown>, viewport: HandoffViewport): HandoffCdpCommand[] {
  const action = actionOf(input, Object.keys(TOUCH_TYPES));
  const points = input.points;
  if (!Array.isArray(points)) throw invalid("touch input needs a points array");
  if (points.length > 10) throw invalid("touch input carries at most 10 points");
  const touchPoints = points.map((pointValue, index) => {
    const { x, y } = point(record(pointValue), viewport);
    return { x, y, id: nonNegativeInt(record(pointValue).id) ?? index };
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
): { x: number; y: number } {
  const width = positive(viewport.width) ?? DEFAULT_VIEWPORT.width;
  const height = positive(viewport.height) ?? DEFAULT_VIEWPORT.height;
  return {
    x: Math.round(clamp01(input.fx) * width),
    y: Math.round(clamp01(input.fy) * height),
  };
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
