// Every terminal path leaves no cursor host behind: a paint still in flight when teardown
// bumps the tab epoch must not resurrect the host, a replaced tab id rests the standing-in
// tab, a navigation after teardown repaints no cursor, and releasing the painter hides the
// glyph so its host removes itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";

const paints = [];
const attempts = [];
let paintResult = true;
let filesGate = null;
let releaseFiles = null;
const failTabs = new Set();
globalThis.chrome = {
  runtime: { id: "test", getURL: (path) => "chrome-extension://test/" + path },
  storage: { local: { get: async () => ({}) } },
  tabs: { onRemoved: { addListener: () => undefined } },
  action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  scripting: {
    executeScript: async (options) => {
      attempts.push({ tabId: options.target?.tabId, files: Boolean(options.files) });
      if (failTabs.has(options.target?.tabId)) throw new Error("scripting unavailable");
      if (options.files) {
        if (filesGate) await filesGate;
        return [{}];
      }
      if (options.args?.length === 3) {
        paints.push({ tabId: options.target?.tabId, update: options.args[0] });
        return [{ result: paintResult }];
      }
      return [{ result: undefined }];
    },
  },
};

const cursor = await import("../dist/native-browser-cursor.js");
const replaced = await import("../dist/native-browser-replaced.js");
const { cursorFunctionSource } = await import("../dist/cursor-page.js");
const { CURSOR_MARK, CURSOR_TOKEN_CSS } = await import("../dist/cursor-mark.js");
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const paintsFor = (tabId) => paints.filter((paint) => paint.tabId === tabId);

test("a paint loading the painter when teardown lands does not resurrect the host", async () => {
  paintResult = false;
  filesGate = new Promise((done) => {
    releaseFiles = done;
  });
  cursor.showAgentCursor({ tabId: 41 }, 100, 100);
  await settle();
  assert.equal(
    attempts.some((a) => a.files),
    true,
    "painter load in flight",
  );
  await cursor.removeAgentCursor(41);
  releaseFiles();
  filesGate = null;
  await settle();
  assert.equal(paintsFor(41).length, 1, "only the pre-teardown paint attempt may run");
  paintResult = true;
});

test("teardown of a replaced tab id rests the tab standing in for it", async () => {
  replaced.recordReplacement(50, 51);
  attempts.length = 0;
  await cursor.removeAgentCursor(50);
  assert.equal(
    attempts.some((a) => a.tabId === 51),
    true,
    "remove script targets the replacement tab",
  );
});

test("a navigation after teardown repaints no cursor; a driven tab still resumes", async () => {
  paints.length = 0;
  cursor.resumeAgentCursor(60);
  await settle();
  assert.equal(paintsFor(60).length, 0, "never-driven tab stays clean");
  cursor.showAgentCursor({ tabId: 60 }, 80, 90);
  await settle();
  assert.equal(paintsFor(60).at(-1)?.update.x, 80);
  await cursor.removeAgentCursor(60);
  paints.length = 0;
  cursor.resumeAgentCursor(60);
  await settle();
  assert.equal(paintsFor(60).length, 0, "torn-down tab gets no fresh cursor on navigation");
  cursor.showAgentCursor({ tabId: 61 }, 120, 90);
  await settle();
  paints.length = 0;
  cursor.resumeAgentCursor(61);
  await settle();
  assert.equal(paintsFor(61).at(-1)?.update.resume, true, "driven tab resumes the cursor");
});

test("clearing one session rests every tab even when one remove fails", async () => {
  const session = await import("../dist/native-browser-session.js");
  session.bindBrowserSession(70, "chat-teardown");
  session.bindBrowserSession(71, "chat-teardown");
  attempts.length = 0;
  failTabs.add(70);
  await cursor.clearAgentCursors("chat-teardown");
  failTabs.delete(70);
  assert.equal(
    attempts.some((a) => a.tabId === 70),
    true,
  );
  assert.equal(
    attempts.some((a) => a.tabId === 71),
    true,
    "second tab still rested",
  );
});

test("finalize rests cursors before any bookkeeping that could throw", () => {
  const host = readFileSync(new URL("../src/code-runtime-host.ts", import.meta.url), "utf8");
  const finalize = host.slice(host.indexOf("function finalize"));
  const rest = finalize.indexOf("restedTabIds(cell, others)");
  assert.notEqual(rest, -1);
  assert.ok(
    rest < finalize.indexOf("keepStepsTabs(cell.run.chatId"),
    "rest precedes keepStepsTabs",
  );
  assert.ok(rest < finalize.indexOf("currentInventoryTabs()"), "rest precedes inventory reads");
  const jobs = readFileSync(new URL("../src/code-runtime-job-control.ts", import.meta.url), "utf8");
  assert.match(jobs, /removeAgentCursor\(tabId\)/, "jobs rest their tabs on settle/lose/cancel");
});

test("releasing the painter hides the glyph and the host leaves the page", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { window, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  const scope = {
    document,
    MutationObserver:
      window.MutationObserver ??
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
  const hostOf = () => {
    for (const child of document.documentElement.children) if (child.__s) return child;
    return undefined;
  };
  paint({ x: 400, y: 300 });
  const s = hostOf().__s;
  assert.equal(s.agent, true);
  paint({ release: true });
  assert.equal(s.cursorShown, false, "release hides the glyph");
  assert.equal(s.cursor.style.opacity, "0");
  t.mock.timers.tick(1300);
  assert.equal(hostOf(), undefined, "host  leaves the DOM");
});
