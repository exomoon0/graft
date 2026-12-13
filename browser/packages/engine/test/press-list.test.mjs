// Category 2 item 4: page.press("Enter") aliases to keyboard.press instead of treating the
// key name as a CSS selector and doing nothing; page.list() still finds rows when <main> is
// inert/hidden behind a dialog (no client rects, empty innerText).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { BrowserStepSchema } from "@browserkit/protocol";
import { browserListApi } from "../dist/code-api-list.js";
import { preludeFunction } from "../dist/trusted-page-reads.js";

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
  url: "https://x.test/search",
  title: "Search",
  status: "complete",
  active: true,
  pinned: false,
  groupId: -1,
  documentEpoch: 1,
  mine: true,
  label: "p1",
};
const sandbox = readFileSync(new URL("../src/code-realm-source.ts", import.meta.url), "utf8");

async function sandboxSource() {
  const from = new Map();
  for (const match of sandbox.matchAll(/import \{([^}]+)\} from "\.\/([\w-]+)\.js";/g))
    for (const name of match[1].split(",").map((part) => part.trim()))
      if (name) from.set(name, match[2]);
  const list = /evaluate\(\s*\[([\s\S]*?)\]\.join/.exec(sandbox);
  assert.ok(list, "code-realm-source.ts evaluates a joined list of runtime parts");
  const base = new URL("../dist/", import.meta.url);
  const parts = [];
  for (const name of list[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const module = await import(new URL(`${from.get(name)}.js`, base));
    assert.equal(typeof module[name], "string", `${name} is runtime source`);
    parts.push(module[name]);
  }
  return parts.join("\n");
}

function issues(error) {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
    .join("; ");
}

async function realm(source) {
  const steps = [];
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
      if (!parsed.success)
        throw new Error(
          `INVALID_INPUT: ${String(request.op)} ${issues(parsed.error)}`.slice(0, 400),
        );
      steps.push(parsed.data);
    }
    if (request?.browserInfo) return { clientInstanceIds: [KEY.clientInstanceId] };
    if (request?.op === "listTabs") return { kind: "tabs", focusedWindowId: 1, tabs: [TAB] };
    if (request?.op === "observe")
      return {
        kind: "semantic",
        target: request.target,
        url: TAB.url,
        title: TAB.title,
        nodes: [],
        documentEpoch: 1,
        snapshotId: "snap-1",
      };
    if (request?.op === "keys") return { kind: "input", data: { keys: request.keys } };
    return {};
  };
  vm.runInContext(source, context, { filename: "sandbox.js" });
  return {
    steps,
    async cell(code) {
      steps.length = 0;
      vm.runInContext("__beginCell()", context);
      let value, error;
      try {
        value = await vm.runInContext(`(async () => {\n${code}\n})()`, context);
      } catch (caught) {
        error = caught;
      }
      try {
        await vm.runInContext("__finishCell()", context);
      } catch {}
      return { value, error, steps: [...steps] };
    },
  };
}

test('page.press("Enter") presses the key on the page, like keyboard.press', async () => {
  const box = await realm(await sandboxSource());
  await box.cell("await browser.tabs();");
  const entered = await box.cell(
    `return await browser.page(${JSON.stringify(KEY)}).press("Enter");`,
  );
  assert.equal(entered.error, undefined, String(entered.error?.message ?? entered.error));
  const keys = entered.steps.find((step) => step.op === "keys");
  assert.ok(keys, `expected a keys step, saw ${JSON.stringify(entered.steps)}`);
  assert.equal(keys.keys, "Enter");

  const escaped = await box.cell(
    `return await browser.page(${JSON.stringify(KEY)}).press("Escape");`,
  );
  assert.equal(escaped.steps.find((step) => step.op === "keys")?.keys, "Escape");

  const mistyped = await box.cell(
    `return await browser.page(${JSON.stringify(KEY)}).press("not-a-key-or-element");`,
  );
  assert.match(String(mistyped.error?.message ?? mistyped.error), /INVALID_INPUT: page\.press/);
  assert.match(
    String(mistyped.error?.message ?? mistyped.error),
    /keyboard\.press/,
    "the hint names the alias instead of failing silently",
  );
});

// Enter/Space activate the focused element themselves: a locator press of either must issue
// the press step (which focuses engine-side) and never a click first, in any spelling.
test("locator Enter/Space presses never pre-click, whatever the spelling", async () => {
  const box = await realm(await sandboxSource());
  await box.cell("await browser.tabs();");
  for (const [spelling, key] of [
    ["Enter", "Enter"],
    ["enter", "Enter"],
    ["Space", "Space"],
    [" ", "Space"],
  ]) {
    const pressed = await box.cell(
      `return await browser.page(${JSON.stringify(KEY)}).locator("button").press(${JSON.stringify(spelling)});`,
    );
    assert.equal(
      pressed.error,
      undefined,
      `${JSON.stringify(spelling)}: ${String(pressed.error?.message ?? pressed.error)}`,
    );
    assert.equal(
      pressed.steps.some((step) => step.op === "click" || step.op === "pointer"),
      false,
      `${JSON.stringify(spelling)} must not pre-click: ${JSON.stringify(pressed.steps)}`,
    );
    const step = pressed.steps.find((candidate) => candidate.op === "press");
    assert.ok(step, `${JSON.stringify(spelling)} issues a press step`);
    assert.equal(step.key, key);
  }
});

// __listStep against a stand-in DOM: rows present but rectless and innerText-empty, as when
// <main> sits inert behind a dialog (x.com/search).
const listStep = preludeFunction(browserListApi, "__listStep");

test("the list step falls back to present rows with textContent when main is dialog-hidden", async () => {
  const body = { tagName: "BODY" };
  const wrap = { parentElement: body };
  const row = (text, href) => ({
    innerText: "",
    textContent: text,
    id: "",
    parentElement: wrap,
    getClientRects: () => [],
    getBoundingClientRect: () => ({ height: 60 }),
    getAttribute: () => null,
    contains: () => false,
    querySelector: () => ({ href }),
  });
  const articles = [
    row("First post", "https://x.test/a/status/1"),
    row("Second post", "https://x.test/a/status/2"),
    row("Third post", "https://x.test/a/status/3"),
  ];
  const scrollingElement = { scrollTop: 0, clientHeight: 600, scrollHeight: 600 };
  const document = {
    body,
    scrollingElement,
    querySelectorAll: (css) => (css === "article" ? articles : []),
  };
  const win = { innerHeight: 600, dispatchEvent: () => true };
  const run = new Function(
    "document",
    "window",
    "getComputedStyle",
    "Event",
    "setTimeout",
    `return (${listStep})(null, {budgetMs: 250, screens: 2, waitMs: 30});`,
  );
  const result = await run(document, win, () => ({ overflowY: "visible" }), Event, setTimeout);
  assert.equal(result.selector, "article", "present rows are chosen when none are visible");
  assert.deepEqual(
    result.items.map((item) => item.text),
    ["First post", "Second post", "Third post"],
    "textContent stands in for the empty innerText",
  );
  assert.deepEqual(
    result.items.map((item) => item.href),
    articles.map((a) => a.querySelector().href),
  );
});
