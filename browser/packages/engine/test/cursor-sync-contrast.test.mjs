import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { CURSOR_MARK, CURSOR_TOKEN_CSS, CURSOR_VARS } from "../dist/cursor-mark.js";
import { cursorFunctionSource, cursorVisible } from "../dist/cursor-page.js";

function createPage(t, { reducedMotion = false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { window: domWindow, document } = parseHTML(
    "<!doctype html><html><head></head><body></body></html>",
  );
  const rafQueue = [];
  const scope = {
    document,
    Event: domWindow.Event,
    window: { innerWidth: 1920, innerHeight: 1080 },
    MutationObserver:
      domWindow.MutationObserver ??
      class {
        observe() {}
        disconnect() {}
      },
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1920,
    innerHeight: 1080,
    requestAnimationFrame: (run) => {
      const id = rafQueue.length + 1;
      rafQueue.push({ id, run, cancelled: false });
      return id;
    },
    cancelAnimationFrame: (id) => {
      const item = rafQueue.find((r) => r.id === id);
      if (item) item.cancelled = true;
    },
    matchMedia: (q) => ({ matches: q.includes("prefers-reduced-motion") ? reducedMotion : false }),
    addEventListener: () => undefined,
  };
  const saved = {};
  for (const [key, value] of Object.entries(scope)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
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
  return { paint, state, document, rafQueue };
}

test("click (press: true) snaps immediately to target with ripple and zero glide lag", (t) => {
  const { paint, state } = createPage(t, { reducedMotion: false });
  paint({ x: 100, y: 120 });
  assert.equal(state().cursor.style.transform, "translate(100px,120px)");

  // Click far away (680px away) without explicit place flag -> MUST snap immediately to (780, 120)
  paint({ x: 780, y: 120, press: true });
  assert.equal(
    state().cursor.style.transform,
    "translate(780px,120px)",
    "cursor tip must land at click target immediately",
  );
  assert.equal(
    state().cursor.classList.contains("down"),
    true,
    "press down state active immediately",
  );
  assert.equal(state().ripple.classList.contains("on"), true, "ripple ring active immediately");
});

test("click cancels any in-flight hover glide before placing cursor and ripple", (t) => {
  const { paint, state, rafQueue } = createPage(t, { reducedMotion: false });
  paint({ x: 100, y: 120 });
  paint({ x: 500, y: 400, press: false });
  const hoverFrameId = state().frame;
  const hoverRaf = rafQueue.find((r) => r.id === hoverFrameId);
  assert.ok(hoverRaf && !hoverRaf.cancelled, "hover started rAF glide");

  paint({ x: 900, y: 240, press: true });
  assert.equal(hoverRaf.cancelled, true, "in-flight hover glide must be cancelled on press");
  assert.equal(state().cursor.style.transform, "translate(900px,240px)");
  assert.equal(state().ripple.classList.contains("on"), true);
});

test("hover (press: false) still glides when reduced motion is off", (t) => {
  const { paint, state, rafQueue } = createPage(t, { reducedMotion: false });
  paint({ x: 100, y: 100 });
  const beforeLen = rafQueue.length;
  paint({ x: 700, y: 400, press: false });
  assert.ok(rafQueue.length > beforeLen, "hover queues rAF glide");
  assert.notEqual(
    state().cursor.style.transform,
    "translate(700px,400px)",
    "hover starts from prior position and glides",
  );
});

test("two-tone graphite/white I-beam, ripple, spotlight, and drag trail are present", (t) => {
  const { paint, state } = createPage(t);
  paint({
    x: 300,
    y: 200,
    text: true,
    from: { x: 100, y: 100 },
    spotlight: { x: 250, y: 180, width: 120, height: 40 },
  });
  const s = state();
  const ibeamPaths = s.root.querySelectorAll("svg.t path");
  assert.equal(ibeamPaths.length, 2, "I-beam must have outer white casing + inner graphite core");
  assert.equal(ibeamPaths[0].getAttribute("stroke"), "var(--graft-cursor-ibeam-casing)");
  assert.equal(ibeamPaths[1].getAttribute("stroke"), "var(--graft-cursor-ibeam-core)");

  const trailPaths = s.root.querySelectorAll("svg.trail path");
  assert.equal(
    trailPaths.length,
    2,
    "drag trail must have outer white casing + inner graphite core",
  );

  const styleText = [...s.root.querySelectorAll("style")].map((el) => el.textContent).join("\n");
  assert.match(styleText, /var\(--graft-island-ripple-halo\)/, "ripple has white halo");
  assert.match(styleText, /var\(--graft-island-ring-halo\)/, "spotlight ring has white halo");
  assert.match(
    styleText,
    /@media \(prefers-reduced-motion: reduce\)/,
    "CSS reduced-motion rule present",
  );
});

test("zero vermilion / red-orange accents in cursor palette", () => {
  const vermilionRe = /#(?:e34|ff4|ff5|d94|c83|f04|f14|f24|e03|d03|c03|ea4|ef4|f43|e63)/i;
  for (const [k, v] of Object.entries(CURSOR_VARS)) {
    assert.ok(!vermilionRe.test(v), `vermilion-like color in ${k}: ${v}`);
  }
  assert.equal(CURSOR_VARS["--graft-cursor-ibeam-core"], "#1d1d1f");
  assert.equal(CURSOR_VARS["--graft-cursor-ibeam-casing"], "rgb(255 255 255 / 92%)");
});

test("pointer and debugger press call sites place the cursor immediately", () => {
  const pointer = readFileSync(
    new URL("../src/native-browser-pointer.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    pointer,
    /showAgentCursor\(debuggee,\s*step\.x,\s*step\.y,\s*isPress,\s*isPress \? \{ place: true \} : \{\}\)/,
  );
  const dbg = readFileSync(new URL("../src/native-browser-debugger.ts", import.meta.url), "utf8");
  assert.equal(
    (dbg.match(/showAgentCursor\(debuggee,\s*x,\s*y,\s*true,\s*\{ place: true \}\)/g) ?? []).length,
    2,
    "clickAt and holdAt both pass { place: true }",
  );
});

test("existing cursor visibility and release teardown contracts preserved", (t) => {
  assert.equal(cursorVisible({}), false);
  assert.equal(cursorVisible({ cursorShown: true, opacity: "1" }), true);
  const { paint, state } = createPage(t);
  paint({ x: 400, y: 300 });
  paint({ release: true });
  assert.equal(state().cursorShown, false);
  assert.equal(state().cursor.style.opacity, "0");
  t.mock.timers.tick(1300);
  assert.equal(state(), undefined, "host removed cleanly after rest timer");
});
