// Remote-view input mapping: viewer messages become sanitized DevTools Protocol commands or
// navigation/tab/control actions. Every value is bounded and validated before it reaches the
// tab; errors never echo key text, paste text, URLs, or tokens. Mouse positions arrive as
// fractions of the painted frame (0..1), so phone and laptop viewers drive the same CSS pixels.

export interface RemoteViewViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

export interface RemoteViewCdpCommand {
  method: string;
  params: Record<string, unknown>;
}

export interface RemoteViewFence {
  seq?: number;
  epoch?: string;
  targetGen?: number;
  viewportGen?: number;
}

export type RemoteViewActionBody =
  | { kind: "input"; commands: RemoteViewCdpCommand[] }
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" }
  | { kind: "tab-switch"; tabId: number }
  | { kind: "takeover" }
  | { kind: "handback" }
  | { kind: "ping" };

export type RemoteViewAction = { fence: RemoteViewFence } & RemoteViewActionBody;

const DEFAULT_VIEWPORT: RemoteViewViewport = { width: 1280, height: 720 };
const BUTTONS = new Set(["left", "middle", "right"]);
const MAX_KEY_LENGTH = 64;
const MAX_TEXT_LENGTH = 8192;
const MAX_URL_LENGTH = 2048;
const MAX_WHEEL_DELTA = 2000;
const MAX_TOUCH_POINTS = 10;
const MAX_TAB_ID = 2_147_483_647;

export function parseRemoteViewMessage(
  candidate: unknown,
  viewport: RemoteViewViewport = DEFAULT_VIEWPORT,
): RemoteViewAction {
  const input = record(candidate);
  const fence = parseFence(input);
  return { ...parseBody(input, viewport), fence };
}

function parseFence(input: Record<string, unknown>): RemoteViewFence {
  const fence: RemoteViewFence = {};
  const seq = optionalRangeInt(input.seq, 1, MAX_TAB_ID, "sequence number is invalid");
  if (seq !== undefined) fence.seq = seq;
  const epoch = optionalEpoch(input.epoch);
  if (epoch !== undefined) fence.epoch = epoch;
  const targetGen = optionalRangeInt(
    input.targetGen,
    0,
    MAX_TAB_ID,
    "target generation is invalid",
  );
  if (targetGen !== undefined) fence.targetGen = targetGen;
  const viewportGen = optionalRangeInt(
    input.viewportGen,
    0,
    MAX_TAB_ID,
    "viewport generation is invalid",
  );
  if (viewportGen !== undefined) fence.viewportGen = viewportGen;
  return fence;
}

function optionalRangeInt(
  value: unknown,
  min: number,
  max: number,
  message: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw invalid(message);
  return value;
}

function optionalEpoch(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.length > 128) throw invalid("epoch is invalid");
  return value;
}

const SIMPLE_ACTIONS: Record<string, RemoteViewActionBody> = {
  takeover: { kind: "takeover" },
  handback: { kind: "handback" },
  ping: { kind: "ping" },
};

function parseBody(
  input: Record<string, unknown>,
  viewport: RemoteViewViewport,
): RemoteViewActionBody {
  const type = input.type;
  if (type === "mouse" || type === "wheel") return mouse(input, viewport, type === "wheel");
  if (type === "key") return { kind: "input", commands: [key(input)] };
  if (type === "paste" || type === "text" || type === "insertText")
    return { kind: "input", commands: paste(input) };
  if (type === "touch") return touch(input, viewport);
  if (type === "nav") return nav(input);
  if (type === "tab") return tab(input);
  const simple = typeof type === "string" ? SIMPLE_ACTIONS[type] : undefined;
  if (simple) return simple;
  throw invalid("unknown message type");
}

function mouse(
  input: Record<string, unknown>,
  viewport: RemoteViewViewport,
  wheelAlias: boolean,
): RemoteViewActionBody {
  const { x, y } = point(input, viewport);
  const action = wheelAlias ? "wheel" : actionOf(input, ["move", "down", "up", "click", "wheel"]);
  if (action === "wheel") return mouseWheel(input, x, y);
  if (action === "move") return mouseMove(input, x, y);
  return mouseButton(input, x, y, action);
}

function mouseWheel(input: Record<string, unknown>, x: number, y: number): RemoteViewActionBody {
  return {
    kind: "input",
    commands: [
      command("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: boundedDelta(input.deltaX),
        deltaY: boundedDelta(input.deltaY),
      }),
    ],
  };
}

function mouseMove(input: Record<string, unknown>, x: number, y: number): RemoteViewActionBody {
  const buttons = optionalInt(input.buttons, 0, 31);
  return {
    kind: "input",
    commands: [
      command("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        ...(buttons !== undefined ? { buttons } : {}),
      }),
    ],
  };
}

function mouseButton(
  input: Record<string, unknown>,
  x: number,
  y: number,
  action: string,
): RemoteViewActionBody {
  const button =
    typeof input.button === "string" && BUTTONS.has(input.button) ? input.button : "left";
  const clickCount = optionalInt(input.clickCount, 1, 3) ?? 1;
  const mask = button === "right" ? 2 : button === "middle" ? 4 : 1;
  const base = { x, y, button, clickCount };
  if (action === "click") {
    return {
      kind: "input",
      commands: [
        command("Input.dispatchMouseEvent", {
          type: "mousePressed",
          ...base,
          buttons: mask,
        }),
        command("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...base,
          buttons: 0,
        }),
      ],
    };
  }
  const down = action === "down";
  return {
    kind: "input",
    commands: [
      command("Input.dispatchMouseEvent", {
        type: down ? "mousePressed" : "mouseReleased",
        ...base,
        buttons: down ? mask : 0,
      }),
    ],
  };
}

interface KeyParts {
  action: "down" | "up";
  name: string;
  text?: string;
  code?: string;
  modifiers?: number;
  virtual?: number;
}

function key(input: Record<string, unknown>): RemoteViewCdpCommand {
  const action = actionOf(input, ["down", "up"]) as "down" | "up";
  const parts = keyParts(input, action);
  const base = keyBase(parts);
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

function keyParts(input: Record<string, unknown>, action: "down" | "up"): KeyParts {
  const text = optionalKeyText(input.text);
  const keyName = optionalKeyName(input.key);
  const name = keyName ?? text ?? "";
  if (!name) throw invalid("key input needs a key or text");
  const code = optionalKeyCode(input.code);
  const modifiers = modifiersOf(input);
  const virtual = virtualKeyCode(name, code);
  return {
    action,
    name,
    ...(text ? { text } : {}),
    ...(code ? { code } : {}),
    ...(modifiers !== undefined ? { modifiers } : {}),
    ...(virtual !== undefined ? { virtual } : {}),
  };
}

function optionalKeyText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return boundedText(value, "key text");
}

function optionalKeyName(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return boundedString(value, "key name", MAX_KEY_LENGTH);
}

function optionalKeyCode(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return boundedString(value, "key code", 32);
}

function keyBase(parts: KeyParts): Record<string, unknown> {
  return {
    key: parts.name,
    ...(parts.code ? { code: parts.code } : {}),
    ...(parts.virtual !== undefined ? { windowsVirtualKeyCode: parts.virtual } : {}),
    ...(parts.modifiers !== undefined ? { modifiers: parts.modifiers } : {}),
  };
}

const MODIFIER_FIELDS: ReadonlyArray<readonly [readonly string[], number]> = [
  [["alt", "altKey"], 1],
  [["ctrl", "control", "ctrlKey"], 2],
  [["meta", "metaKey", "command"], 4],
  [["shift", "shiftKey"], 8],
];

function modifiersOf(input: Record<string, unknown>): number | undefined {
  const bitmask = optionalInt(input.modifiers, 0, 15);
  if (bitmask !== undefined) return bitmask > 0 ? bitmask : undefined;
  let bits = 0;
  for (const [names, bit] of MODIFIER_FIELDS)
    if (names.some((name) => input[name] === true)) bits |= bit;
  return bits > 0 ? bits : undefined;
}

function isPasteChord(parts: KeyParts): boolean {
  return (
    parts.action === "down" &&
    ((parts.modifiers ?? 0) & 0b0110) !== 0 &&
    (parts.name.toLowerCase() === "v" || parts.code === "KeyV")
  );
}

function paste(input: Record<string, unknown>): RemoteViewCdpCommand[] {
  if (typeof input.text !== "string") throw invalid("paste input needs text");
  if (!input.text) return [];
  if (input.text.length > MAX_TEXT_LENGTH) throw invalid("paste text is too large");
  return [command("Input.insertText", { text: input.text })];
}

function touch(input: Record<string, unknown>, viewport: RemoteViewViewport): RemoteViewActionBody {
  const types = {
    start: "touchStart",
    move: "touchMove",
    end: "touchEnd",
    cancel: "touchCancel",
  } as const;
  const action = actionOf(input, Object.keys(types)) as keyof typeof types;
  const points = input.points;
  if (!Array.isArray(points)) throw invalid("touch input needs a points array");
  if (points.length > MAX_TOUCH_POINTS) throw invalid("too many touch points");
  const touchPoints = points.map((value, index) => {
    const pointRecord = record(value);
    const { x, y } = point(pointRecord, viewport);
    return { x, y, id: optionalInt(pointRecord.id, 0, 1_000_000) ?? index };
  });
  return {
    kind: "input",
    commands: [
      command("Input.dispatchTouchEvent", {
        type: types[action],
        touchPoints,
      }),
    ],
  };
}

function nav(input: Record<string, unknown>): RemoteViewActionBody {
  const action = actionOf(input, ["back", "forward", "reload", "goto"]);
  if (action === "back") return { kind: "back" };
  if (action === "forward") return { kind: "forward" };
  if (action === "reload") return { kind: "reload" };
  return { kind: "navigate", url: sanitizeNavigationUrl(input.url) };
}

function tab(input: Record<string, unknown>): RemoteViewActionBody {
  if (input.action !== "switch") throw invalid("tab action must be switch");
  const tabId = input.tabId;
  if (typeof tabId !== "number" || !Number.isSafeInteger(tabId) || tabId < 0 || tabId > MAX_TAB_ID)
    throw invalid("tab id is invalid");
  return { kind: "tab-switch", tabId };
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** URL-bar input: http/https only, no control characters, bounded, normalized. */
export function sanitizeNavigationUrl(raw: unknown): string {
  if (typeof raw !== "string") throw invalid("navigation URL must be text");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) throw invalid("navigation URL is invalid");
  if (hasControlCharacter(trimmed)) throw invalid("navigation URL has control characters");
  if (trimmed.startsWith("//")) throw invalid("navigation URL must include a scheme");
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw invalid("navigation URL is invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw invalid("navigation URL must be http or https");
  if (!parsed.hostname) throw invalid("navigation URL needs a host");
  if (parsed.href.length > MAX_URL_LENGTH) throw invalid("navigation URL is too long");
  return parsed.href;
}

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
  viewport: RemoteViewViewport,
): { x: number; y: number } {
  const width = positive(viewport.width) ?? DEFAULT_VIEWPORT.width;
  const height = positive(viewport.height) ?? DEFAULT_VIEWPORT.height;
  const scale = saneScale(viewport.deviceScaleFactor) ?? 1;
  const cssWidth = width / scale;
  const cssHeight = height / scale;
  const fx = fraction(input.fx);
  const fy = fraction(input.fy);
  return {
    x: Math.min(cssWidth - 1, Math.max(0, Math.round(fx * cssWidth))),
    y: Math.min(cssHeight - 1, Math.max(0, Math.round(fy * cssHeight))),
  };
}

const fraction = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw invalid("a position fraction must be a finite number");
  return Math.min(1, Math.max(0, value));
};

const boundedDelta = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(MAX_WHEEL_DELTA, Math.max(-MAX_WHEEL_DELTA, Math.round(value)));
};

function boundedString(value: string, label: string, max: number): string {
  if (value.length > max) throw invalid(`${label} is too long`);
  return value;
}

function boundedText(value: string, label: string): string {
  if (value.length > MAX_TEXT_LENGTH) throw invalid(`${label} is too long`);
  return value;
}

function optionalInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw invalid("numeric input is out of range");
  return value;
}

const positive = (value: number): number | undefined =>
  Number.isFinite(value) && value > 0 ? value : undefined;

const saneScale = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 8
    ? value
    : undefined;

function actionOf(input: Record<string, unknown>, allowed: string[]): string {
  const action = input.action;
  if (typeof action !== "string" || !allowed.includes(action))
    throw invalid("action is not allowed");
  return action;
}

function record(candidate: unknown): Record<string, unknown> {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
    throw invalid("input must be an object");
  return candidate as Record<string, unknown>;
}

const command = (method: string, params: Record<string, unknown>): RemoteViewCdpCommand => ({
  method,
  params,
});

const invalid = (detail: string): Error => new Error(`INVALID_REMOTE_VIEW_INPUT: ${detail}`);
