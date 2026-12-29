// Keyboard input through the debugger: named keys, modifier combos, plain text typed as keys,
// and macOS editing commands. The pointer/keys interaction entry point lives here so
// native-browser-input.ts keeps to element preparation and actions.
import type { BrowserExecutorRequest } from "@browserkit/protocol";
import { send } from "./cdp/send.js";
import { dwellKeyDown, humanType, paceKey } from "./native-browser-human-input.js";
import { KEY_CODES, KEY_MASKS } from "./native-browser-keys.js";
import { dispatchPointer } from "./native-browser-pointer.js";
import { focusFilledPassword } from "./native-browser-vault.js";

const keys: Record<string, [string, number, string?]> = {
  Enter: ["Enter", 13, "\r"],
  Tab: ["Tab", 9],
  Escape: ["Escape", 27],
  Backspace: ["Backspace", 8],
  Delete: ["Delete", 46],
  ArrowUp: ["ArrowUp", 38],
  ArrowDown: ["ArrowDown", 40],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowRight: ["ArrowRight", 39],
  Home: ["Home", 36],
  End: ["End", 35],
  Space: ["Space", 32, " "],
};
import { resolveKeyLayoutEntry, type KeyLayoutName } from "./native-browser-key-layouts.js";

export {
  KEY_LAYOUTS,
  resolveKeyLayoutEntry,
  type KeyLayoutName,
} from "./native-browser-key-layouts.js";

const MAX_HOLD_MS = 15_000;

export interface PressKeyOptions {
  /** Send Shift+Enter instead of bare Enter (newline without submitting forms/chats). */
  shiftEnter?: boolean;
  /** Hold the key down for this many milliseconds (long-press), clamped to [0, 15000]. */
  holdMs?: number;
  /** Optional non-Latin physical key layout hint (cyrillic | greek). */
  keyLayout?: KeyLayoutName;
}

function clampHoldMs(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return Math.max(0, Math.min(MAX_HOLD_MS, Math.round(ms)));
}

export async function pressKey(
  debuggee: chrome.debugger.Debuggee,
  key: string,
  options: PressKeyOptions = {},
): Promise<void> {
  const effectiveKey = options.shiftEnter ? "Enter" : key;
  const entry = keys[effectiveKey];
  const layoutEntry = entry ? undefined : resolveKeyLayoutEntry(effectiveKey, options.keyLayout);
  if (!entry && !layoutEntry) throw new Error("INVALID_TARGET");
  const code = entry ? entry[0] : layoutEntry!.code;
  const windowsVirtualKeyCode = entry ? entry[1] : layoutEntry!.windowsVirtualKeyCode;
  const text = entry ? entry[2] : layoutEntry!.key;
  const modifiers = options.shiftEnter || layoutEntry?.shift ? KEY_MASKS.Shift : 0;
  const event = {
    key: effectiveKey === "Space" ? " " : effectiveKey,
    code,
    windowsVirtualKeyCode,
    ...(modifiers ? { modifiers } : {}),
  };
  await paceKey(debuggee);
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    {
      type: text ? "keyDown" : "rawKeyDown",
      ...event,
      ...(text ? { text, unmodifiedText: text } : {}),
    },
    { label: "pressKey" },
  );
  const hold = clampHoldMs(options.holdMs);
  if (hold !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, hold));
  } else {
    await dwellKeyDown(debuggee.tabId);
  }
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    { type: "keyUp", ...event },
    { label: "pressKey" },
  );
}

type Step = Extract<BrowserExecutorRequest["step"], { op: "pointer" | "keys" }>;
export async function executeInteraction(
  debuggee: chrome.debugger.Debuggee,
  step: Step,
): Promise<unknown> {
  if (step.op === "keys") return keyboard(debuggee, step.keys);
  return dispatchPointer(debuggee, step);
}
const IS_MAC = /Mac/i.test(globalThis.navigator?.platform ?? "");
const MAC_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
};
async function keyboard(debuggee: chrome.debugger.Debuggee, combo: string): Promise<unknown> {
  const parts = combo.split("+"),
    key = parts.pop();
  if (!key && combo.length > 1) {
    // "C++": text ending in a plus is typed, not read as a combo.
    await humanType(debuggee, combo, { keys: true });
    return { typed: combo.length };
  }
  if (!key) throw new Error("INVALID_TARGET");
  // Text that only looks like a combo ("C++", "a+b=c") is typed, not pressed.
  if (
    combo.length > 1 &&
    !parts.every((part) => part in KEY_MASKS || part === "ControlOrMeta" || part === "Mod")
  ) {
    await humanType(debuggee, combo, { keys: true });
    return { typed: combo.length };
  }
  let modifiers = 0;
  for (const part of parts) {
    const mask = part === "ControlOrMeta" || part === "Mod" ? (IS_MAC ? 4 : 2) : KEY_MASKS[part];
    if (!mask) throw new Error("Unknown modifier: " + part);
    modifiers |= mask;
  }
  const windowsVirtualKeyCode =
    KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  // Plain text (no modifiers, not a named key) is typed one character at a time.
  if (!parts.length && !(key in KEY_CODES) && key.length > 1) {
    await humanType(debuggee, key, { keys: true });
    return { typed: key.length };
  }
  if (!windowsVirtualKeyCode) throw new Error("Unsupported key");
  // The fill blurred the password: Enter must land in it again or the form never submits and
  // nothing is saved. A focused control is left alone; a locator Enter stays the guard's.
  if (!modifiers && (key === "Enter" || key === "NumpadEnter")) await focusFilledPassword(debuggee);
  const params = { key: key === "Space" ? " " : key, modifiers, windowsVirtualKeyCode };
  // Enter and Space produce text, and Chrome submits a form only when the key event carries it;
  // a keyDown without text left the form unsubmitted (page.keyboard.press('Enter')).
  const text =
    !modifiers && key === "Enter" ? "\r" : !modifiers && key === "Space" ? " " : undefined;
  // macOS runs Cmd shortcuts as editing commands, which synthetic key events do not trigger alone.
  const command = IS_MAC && modifiers === 4 ? MAC_COMMANDS[key.toLowerCase()] : undefined;
  await paceKey(debuggee);
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      ...params,
      ...(text ? { text, unmodifiedText: text } : {}),
      ...(!modifiers && !text && key.length === 1 ? { text: key } : {}),
      ...(command ? { commands: [command] } : {}),
    },
    { label: "keyboard" },
  );
  await dwellKeyDown(debuggee.tabId);
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    { type: "keyUp", ...params },
    { label: "keyboard" },
  );
  return { pressed: combo };
}
