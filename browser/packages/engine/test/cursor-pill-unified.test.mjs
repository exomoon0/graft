import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { HANDOFF_ASK_SELECTOR, showAsk, removeAsk } from "../dist/native-browser-ask.js";
import { CURSOR_MARK, CURSOR_TOKEN_CSS } from "../dist/cursor-mark.js";
import { cursorFunctionSource } from "../dist/cursor-page.js";

function page(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { window: domWindow, document } = parseHTML(
    "<!doctype html><html><head></head><body></body></html>",
  );
  const scope = {
    document,
    Event: domWindow.Event,
    window: { innerWidth: 1280, innerHeight: 800 },
    MutationObserver:
      domWindow.MutationObserver ??
      class {
        observe() {}
        disconnect() {}
      },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (run) => setTimeout(() => run(performance.now()), 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
    matchMedia: () => ({ matches: true }),
    addEventListener: () => undefined,
  };
  const saved = {};
  for (const [key, value] of Object.entries(scope)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const proto = Object.getPrototypeOf(document.createElement("div"));
  if (!proto.getBoundingClientRect)
    proto.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0 });
  delete globalThis.__cursorBus;
  t.after(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.__cursorBus;
  });
  const apply = new Function("return " + cursorFunctionSource())();
  const paint = (update) => apply(update, CURSOR_TOKEN_CSS, CURSOR_MARK);
  const state = () => {
    for (const child of document.documentElement.children) if (child.__s) return child.__s;
    return undefined;
  };
  return { paint, state, document };
}

test("work shows a cursor but no caption pill, glow or handoff card", (t) => {
  const { paint, state, document } = page(t);
  paint({ x: 400, y: 300, caption: "Reading the page" });
  assert.equal(state().cursor.style.opacity, "1");
  assert.equal(state().root.querySelector(".p, .g"), null);
  assert.equal(document.querySelector(HANDOFF_ASK_SELECTOR), null);
});

test("navigation restores the last point without restoring a caption pill", (t) => {
  const { paint, state } = page(t);
  paint({ resume: true, start: { x: 320, y: 210 } });
  assert.equal(state().cursor.style.opacity, "1");
  assert.equal(state().cursor.style.transform, "translate(320px,210px)");
  assert.equal(state().root.querySelector(".p, .g"), null);
});

test("the adaptive handoff card is the only visible ask and follows the cursor", (t) => {
  const { paint, state, document } = page(t);
  paint({ x: 400, y: 300, needs: "Please sign in" });
  showAsk({ style: "", tabId: 7, message: "Please sign in", point: { x: 400, y: 300 } });
  const card = document.querySelector(HANDOFF_ASK_SELECTOR);
  assert.ok(card);
  assert.equal(card.style.left, "412px");
  paint({ x: 1270, y: 760, place: true });
  assert.equal(card.style.left, "938px", "flips to the left at the edge");
  assert.equal(state().root.querySelector(".p, .g"), null);
  showAsk({ style: "", tabId: 7, message: "Confirm the change", confirm: "Confirm" });
  assert.equal(document.querySelectorAll(HANDOFF_ASK_SELECTOR).length, 1);
  assert.notEqual(document.querySelector(HANDOFF_ASK_SELECTOR), card);
  removeAsk();
  assert.equal(document.querySelector(HANDOFF_ASK_SELECTOR), null);
});
