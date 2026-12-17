import { resolveNodeIsolated } from "./cdp/isolated-world.js";
import { send } from "./cdp/send.js";
import { BrowserActionError } from "./native-browser-common.js";

// A press sent to a renderer that has not produced a frame since the page loaded, or that is busy
// committing one, can be dropped: CDP acknowledges the mousePressed, the page never sees a
// mousedown, and the action releases onto nothing (a hold stays "unchanged" after the full dwell;
// a click never fires even though its mouseMoved hover arrived). A password fill can leave a frame
// commit in flight, so the click right after it was dropped the same way. The probe arms a capture
// listener on the target's document or shadow root, waits one visible frame so the page is
// painting, and afterwards reads whether the press reached the target. A press it did not see is
// released off the page and sent again; the dwell or click is timed from the press the page
// actually received.

const ARM = `function (key, button) {
  var el = this, view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  var root = (el.getRootNode && el.getRootNode()) || el.ownerDocument || document;
  var listen = root && root.addEventListener ? root : view;
  var rec = { seen: false };
  var on = function (e) {
    if (e.button !== button) return;
    var path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    // A control with pointer-events:none (a checkbox behind a styled label or overlay, or a text
    // span inside a Radix/HeadlessUI trigger) receives the click through its interactive ancestor,
    // so the mousedown arrives on that ancestor or a sibling inside it.
    var owned = e.target && typeof e.target.contains === "function" && (e.target.contains(el) || el.contains(e.target));
    if (!owned && e.target && typeof e.target.closest === "function") {
      var control = e.target.closest("a[href],button,[role=button],[role=link],[role=combobox],[role=menuitem],[role=option],[role=treeitem],[role=tab],[role=checkbox],[role=switch],[role=radio],[aria-haspopup],[onclick]");
      if (control && control.contains(el)) owned = true;
    }
    if (path.indexOf(el) >= 0 || owned) rec.seen = true;
  };
  listen.addEventListener("mousedown", on, true);
  Object.defineProperty(el, key, {
    configurable: true,
    value: { rec: rec, off: function () { listen.removeEventListener("mousedown", on, true); } },
  });
  return new Promise(function (done) {
    var fallback = setTimeout(function () { done(true); }, 250);
    view.requestAnimationFrame(function () { clearTimeout(fallback); done(true); });
  });
}`;

const READ = `function (key, keep) {
  var probe = this[key];
  if (!probe) return null;
  var seen = probe.rec.seen;
  if (!keep || seen) { probe.off(); delete this[key]; }
  return seen;
}`;

// Why a press never reached the target while the tab is still alive: an open dialog or an
// inert/aria-hidden ancestor made the target unreachable mid-step. Told apart from a gone tab so
// the caller re-resolves against the active dialog instead of being told TARGET_LOST.
const MISS_STATE = `function () {
  var el = this, inert = false;
  for (var n = el; n; ) {
    if (n.hasAttribute && (n.hasAttribute("inert") || n.getAttribute("aria-hidden") === "true")) { inert = true; break; }
    var parent = n.parentElement || n.parentNode;
    if (parent && parent.host) parent = parent.host;
    n = parent && parent.nodeType === 1 ? parent : null;
  }
  var doc = el.ownerDocument || document;
  var dialog = !!(doc && doc.querySelector && doc.querySelector('dialog[open],[role=dialog],[role=alertdialog],[aria-modal="true"]'));
  return { inert: inert, dialog: dialog };
}`;

async function missCause(
  debuggee: chrome.debugger.Debuggee,
  backendNodeId: number,
): Promise<"inert" | "dialog" | undefined> {
  const node = await resolveNodeIsolated(
    debuggee,
    { backendNodeId },
    { label: "pressProbe" },
  ).catch(() => undefined);
  const objectId = node?.object?.objectId;
  if (!objectId) return undefined;
  try {
    const answer = await send<{ result?: { value?: { inert?: boolean; dialog?: boolean } } }>(
      debuggee,
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration: MISS_STATE, returnByValue: true },
      { label: "pressProbe", ms: 2_000 },
    ).catch(() => undefined);
    const value = answer?.result?.value;
    if (value?.inert) return "inert";
    if (value?.dialog) return "dialog";
    return undefined;
  } finally {
    await send(debuggee, "Runtime.releaseObject", { objectId }, { label: "pressProbe" }).catch(
      () => undefined,
    );
  }
}

export interface PressProbe {
  /** True when the page saw the press, false when it did not, undefined when unreadable. */
  seen(final: boolean): Promise<boolean | undefined>;
}

const PROBE_READS = 6;
const PROBE_READ_MS = 50;

export type PressButton = "left" | "middle" | "right" | "back" | "forward";
const BUTTON_CODE: Record<PressButton, number> = {
  left: 0,
  middle: 1,
  right: 2,
  back: 3,
  forward: 4,
};
const BUTTON_BITS: Record<PressButton, number> = {
  left: 1,
  right: 2,
  middle: 4,
  back: 8,
  forward: 16,
};

export async function armPressProbe(
  debuggee: chrome.debugger.Debuggee,
  backendNodeId: number,
  button = 0,
): Promise<PressProbe | undefined> {
  const node = await resolveNodeIsolated(
    debuggee,
    { backendNodeId },
    { label: "pressProbe" },
  ).catch(() => undefined);
  const objectId = node?.object?.objectId;
  if (!objectId) return undefined;
  const key = `__p${Math.random().toString(36).slice(2)}`;
  const armed = await send<{ result?: { value?: unknown } }>(
    debuggee,
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration: ARM,
      arguments: [{ value: key }, { value: button }],
      awaitPromise: true,
      returnByValue: true,
    },
    { label: "pressProbe", ms: 2_000 },
  ).catch(() => undefined);
  if (armed?.result?.value !== true) return undefined;
  const read = async (keep: boolean) => {
    const answer = await send<{ result?: { value?: unknown } }>(
      debuggee,
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: READ,
        arguments: [{ value: key }, { value: keep }],
        returnByValue: true,
      },
      { label: "pressProbe", ms: 2_000 },
    ).catch(() => undefined);
    const value = answer?.result?.value;
    return typeof value === "boolean" ? value : undefined;
  };
  return {
    async seen(final) {
      // The mousedown can trail the CDP ack by a frame or two; give it a short window.
      for (let attempt = 0; attempt < PROBE_READS; attempt++) {
        const last = attempt + 1 === PROBE_READS;
        const value = await read(!(final && last));
        if (value !== false || last) return value;
        await new Promise((done) => setTimeout(done, PROBE_READ_MS));
      }
      return undefined;
    },
  };
}

const PRESS_TRIES = 3;
const OFF_PAGE = { x: -1, y: -1 };

/**
 * Send the mousePressed and, when the target is known, confirm the page received it. A renderer
 * that drops the press (no frame yet, a frame mid-commit) would otherwise get a release with no
 * mousedown: a hold reads as "unchanged" after the whole dwell, and a click never fires. A missed
 * press is released off the page and sent again; one the page never sees is reported instead of
 * acted on blind. The caller sends the final mouseReleased on the target once this returns.
 */
export async function pressConfirmed(
  debuggee: chrome.debugger.Debuggee,
  at: { x: number; y: number },
  target: { debuggee: chrome.debugger.Debuggee; backendNodeId: number } | undefined,
  options: { button?: PressButton; modifiers?: number; label?: string } = {},
): Promise<void> {
  const button = options.button ?? "left";
  const modifiers = options.modifiers ?? 0;
  const held = modifiers ? { modifiers } : {};
  const label = options.label ?? "holdAt";
  const probe = target
    ? await armPressProbe(target.debuggee, target.backendNodeId, BUTTON_CODE[button])
    : undefined;
  const press = (type: "mousePressed" | "mouseReleased", point = at) =>
    send(
      debuggee,
      "Input.dispatchMouseEvent",
      {
        type,
        ...point,
        button,
        clickCount: 1,
        buttons: type === "mousePressed" ? BUTTON_BITS[button] : 0,
        ...held,
      },
      { label },
    );
  for (let attempt = 1; ; attempt++) {
    await press("mousePressed");
    const last = attempt >= PRESS_TRIES;
    if (!probe || (await probe.seen(last)) !== false) return;
    // The browser counts the button as down; release it before the next press. The page never
    // saw that mousedown, so the release goes off the page: released on the target, it reached
    // the control as a stray mouseup (one press, two releases) once the renderer caught up.
    await press("mouseReleased", OFF_PAGE);
    if (last) {
      const cause = target ? await missCause(target.debuggee, target.backendNodeId) : undefined;
      if (cause)
        throw new BrowserActionError(
          "TARGET_BLOCKED",
          cause === "inert"
            ? "A dialog opened or this part of the page became inert while the press was going out; the tab is still open. Re-read the active page/dialog with bu.state() and act inside it."
            : "A dialog opened while the press was going out; the tab is still open. Re-read the active dialog with bu.state() and act inside it.",
        );
      throw new Error(
        "TARGET_LOST: the page never received the press; the press was not delivered",
      );
    }
  }
}
