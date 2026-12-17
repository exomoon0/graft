// page.read() on a heavy SPA: every page call is bounded by the read deadline, a stalled batch
// falls back to visible text, and a stalled list/scroll read still returns what the page had.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { BrowserStepSchema } from "@browserkit/protocol";

const KEY = {
  clientInstanceId: "11111111-1111-4111-8111-111111111111",
  browserRunId: "22222222-2222-4222-8222-222222222222",
  tabId: 562429985,
  tabIncarnation: "33333333-3333-4333-8333-333333333333",
};
const TAB = {
  target: KEY,
  windowId: 1,
  index: 0,
  url: "https://example.test/heavy",
  title: "Heavy",
  status: "complete",
  active: true,
  pinned: false,
  groupId: -1,
  documentEpoch: 1,
  mine: true,
  label: "p1",
};
const VISIBLE = "Visible body text from the page";

const sandbox = readFileSync(new URL("../src/code-realm-source.ts", import.meta.url), "utf8");

async function sandboxSource() {
  const from = new Map();
  for (const match of sandbox.matchAll(/import \{([^}]+)\} from "\.\/([\w-]+)\.js";/g))
    for (const name of match[1].split(",").map((part) => part.trim()))
      if (name) from.set(name, match[2]);
  const list = /evaluate\(\s*\[([\s\S]*?)\]\.join/.exec(sandbox);
  assert.ok(list, "code-realm-source.ts evaluates a joined list of runtime parts");
  const parts = [];
  for (const name of list[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const file = from.get(name);
    const module = await import(new URL(`../dist/${file}.js`, import.meta.url));
    parts.push(module[name]);
  }
  return parts.join("\n");
}

const BATCH_OK = {
  expand: { clicked: [], skipped: [] },
  wait: { settled: true },
  markdown: { markdown: "# Heavy\n\nThe page body", notes: [] },
  title: TAB.title,
  url: TAB.url,
  data: { notes: [] },
  probe: { rows: 0, scrollers: 0, frames: 0, bodyChars: 0, shadows: [] },
};

function reply(request, evaluate) {
  if (request.browserInfo) return { clientInstanceIds: [KEY.clientInstanceId] };
  if (request.op === "listTabs") return { kind: "tabs", focusedWindowId: 1, tabs: [TAB] };
  if (request.op === "openTab") return { kind: "tab", tab: TAB, navigation: "ok" };
  if (request.op === "observe")
    return {
      kind: "semantic",
      target: request.target,
      url: TAB.url,
      title: TAB.title,
      nodes: [],
      documentEpoch: 1,
      snapshotId: "snap-1",
    };
  if (request.op === "evaluate") return evaluate(String(request.expression));
  if (request.op === "frames") return { data: [] };
  if (request.op === "cdp") return { data: { value: { frameTree: { frame: { id: "F1" } } } } };
  if (request.guard) return {};
  return {};
}

async function realm(evaluate) {
  const context = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    performance,
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
  };
  vm.createContext(context);
  context.globalThis = context;
  context.window = context;
  context.__call = async (request) => {
    if (request && typeof request.op === "string") {
      if (request.internal === true) delete request.internal;
      const parsed = BrowserStepSchema.safeParse(request);
      if (!parsed.success) throw new Error(`INVALID_INPUT: ${request.op}`);
    }
    return reply(request, evaluate);
  };
  vm.runInContext(await sandboxSource(), context, { filename: "sandbox.js" });
  return async (code) => {
    vm.runInContext("__beginCell()", context);
    const value = await vm.runInContext(`(async () => {\n${code}\n})()`, context);
    await vm.runInContext("__finishCell()", context).catch(() => undefined);
    return value;
  };
}

const visibleReply = () => ({
  kind: "evaluate",
  data: { value: { url: TAB.url, title: TAB.title, text: VISIBLE }, changed: false },
});

test("a page.read batch that never answers falls back to visible text before the deadline", async () => {
  const cell = await realm((source) => {
    if (source.includes("__readBatch")) return new Promise(() => {});
    if (source.includes("innerText")) return visibleReply();
    if (source.includes("__pageChallenge")) return { kind: "evaluate", data: { value: [] } };
    return { kind: "evaluate", data: { value: null } };
  });
  const started = Date.now();
  const read = await cell(
    "const p = await browser.openTab('https://example.test/heavy');\nreturn await p.read({timeMs: 250});",
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2500, `page.read returned in ${elapsed}ms`);
  assert.equal(read.partial, true);
  assert.equal(read.text, VISIBLE);
  assert.match(read.notes.join("\n"), /fell back to visible text/i);
  assert.match(read.notes.join("\n"), /READ_DEADLINE|deadline/i);
});

test("a failing page.read batch falls back to visible text cleanly", async () => {
  const cell = await realm((source) => {
    if (source.includes("__readBatch")) throw new Error("TIMEOUT: page evaluation exceeded 8000ms");
    if (source.includes("innerText")) return visibleReply();
    return { kind: "evaluate", data: { value: null } };
  });
  const read = await cell(
    "const p = await browser.openTab('https://example.test/heavy');\nreturn await p.read({timeMs: 1000});",
  );
  assert.equal(read.partial, true);
  assert.equal(read.text, VISIBLE);
  assert.match(read.notes.join("\n"), /fell back to visible text/i);
  assert.match(read.notes.join("\n"), /exceeded 8000ms/);
});

test("a stalled list scroll inside page.read is bounded and returns the markdown it had", async () => {
  const cell = await realm((source) => {
    if (source.includes("__readBatch"))
      return {
        kind: "evaluate",
        data: {
          value: {
            ...BATCH_OK,
            probe: { rows: 5, scrollers: 0, frames: 0, bodyChars: 0, shadows: [] },
          },
          changed: false,
        },
      };
    if (source.includes("__listStep")) return new Promise(() => {});
    if (source.includes("__pageChallenge")) return { kind: "evaluate", data: { value: [] } };
    if (source.includes("__readWindowScroll")) return new Promise(() => {});
    return { kind: "evaluate", data: { value: null } };
  });
  const started = Date.now();
  const read = await cell(
    "const p = await browser.openTab('https://example.test/heavy');\nreturn await p.read({timeMs: 900});",
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `page.read returned in ${elapsed}ms`);
  assert.match(read.markdown, /The page body/);
  assert.equal(read.partial, true);
  assert.match(read.notes.join("\n"), /time budget/i);
});
