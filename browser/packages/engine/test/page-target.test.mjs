// The real sandbox source, through the same step check the extension host uses.
// browser.page(tabId).evaluate, openTab then page.read, and the observation after the cell
// must all carry a target key. pin and delta stay on that observation.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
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
  url: "https://pixelscan.net/",
  title: "Pixelscan",
  status: "complete",
  active: true,
  pinned: false,
  groupId: -1,
  documentEpoch: 1,
  mine: true,
  label: "p1",
};

const sandbox = readFileSync(new URL("../src/code-realm-source.ts", import.meta.url), "utf8");

function distBase() {
  if (!process.env.PAGE_TARGET_DIST) return new URL("../dist/", import.meta.url);
  const url = pathToFileURL(process.env.PAGE_TARGET_DIST);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

async function sandboxSource() {
  const from = new Map();
  for (const match of sandbox.matchAll(/import \{([^}]+)\} from "\.\/([\w-]+)\.js";/g)) {
    for (const name of match[1].split(",").map((part) => part.trim()))
      if (name) from.set(name, match[2]);
  }
  const list = /evaluate\(\s*\[([\s\S]*?)\]\.join/.exec(sandbox);
  assert.ok(list, "code-realm-source.ts evaluates a joined list of runtime parts");
  const names = list[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const base = distBase();
  const parts = [];
  for (const name of names) {
    const file = from.get(name);
    assert.ok(file, `${name} is imported from a local module`);
    const module = await import(new URL(`${file}.js`, base));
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

function evaluateValue(expression) {
  const source = String(expression);
  if (source.includes("marker-eval")) return "marker-eval";
  if (source.includes("__pageChallenge")) return [];
  if (source.includes("__listStep")) return { selector: "li", items: [], top: 0, moved: false };
  if (source.includes("__scrollerStep")) return source.includes('"index":-1') ? [] : null;
  // page.read reads the page in one call (__readBatch): expand, settle, Markdown, data, probe.
  if (source.includes("__readBatch"))
    return {
      expand: { clicked: [], skipped: [] },
      wait: { settled: true },
      markdown: { markdown: "hello", notes: [] },
      title: "Pixelscan",
      url: "https://pixelscan.net/",
      data: { notes: [] },
      probe: { rows: 0, scrollers: 0, frames: 0, bodyChars: 0, shadows: [] },
    };
  if (source.includes("__expandRead")) return { clicked: [], skipped: [] };
  if (source.includes("__waitRead")) return { settled: true };
  if (source.includes("__readMarkdown")) return { markdown: "hello", notes: [] };
  if (source.includes("__readPageData") || source.includes("__readMetadata")) return { notes: [] };
  if (source.includes("location.href")) return "https://pixelscan.net/";
  if (source.includes("document.title")) return "Pixelscan";
  if (source.includes("shadowRoot")) return [];
  if (source.includes("__pageSelection") || source.includes("getSelection")) return "";
  if (source.includes("innerText")) return { url: "https://pixelscan.net/", text: "hello" };
  return null;
}

let listed = null;
let openTabReply = null;
function reply(request) {
  if (request.browserInfo) return { clientInstanceIds: [KEY.clientInstanceId] };
  if (request.op === "listTabs") return { kind: "tabs", focusedWindowId: 1, tabs: listed || [TAB] };
  if (request.op === "openTab") return { kind: "tab", tab: openTabReply || TAB, navigation: "ok" };
  if (request.op === "observe") {
    return {
      kind: "semantic",
      target: request.target,
      url: TAB.url,
      title: TAB.title,
      nodes: [],
      documentEpoch: 1,
      snapshotId: "snap-1",
    };
  }
  if (request.op === "evaluate") {
    const value = evaluateValue(request.expression);
    const changed = String(request.expression).includes("marker-eval") ? true : false;
    return { kind: "evaluate", data: { value, changed } };
  }
  if (request.op === "frames") return { data: [] };
  if (request.op === "cdp") {
    if (request.method === "Page.getFrameTree")
      return { data: { value: { frameTree: { frame: { id: "F1" } } } } };
    if (request.method === "Page.createIsolatedWorld")
      return { data: { value: { executionContextId: 1 } } };
    return { data: { value: { result: { value: "" } } } };
  }
  if (request.op === "click") return { kind: "click", outcome: "clicked", data: {}, url: TAB.url };
  if (request.op === "session") return { data: { label: request.label, tab: TAB } };
  if (request.network === "take") return { log: { entries: [] } };
  if (request.network === "failures") return [];
  if (request.siteSkill === "list") return [];
  return {};
}

async function realm(source) {
  const steps = [];
  const logs = [];
  const context = {
    console: {
      log: (...args) => logs.push(args.map(String).join(" ")),
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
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
      if (!parsed.success) {
        throw new Error(
          `INVALID_INPUT: ${String(request.op)} ${issues(parsed.error)}`.slice(0, 400),
        );
      }
      steps.push(parsed.data);
    }
    return reply(request);
  };
  vm.runInContext(source, context, { filename: "sandbox.js" });
  return {
    steps,
    logs,
    async cell(code) {
      steps.length = 0;
      logs.length = 0;
      vm.runInContext("__beginCell()", context);
      let value;
      let error;
      try {
        value = await vm.runInContext(`(async () => {\n${code}\n})()`, context);
      } catch (caught) {
        error = caught;
      }
      try {
        await vm.runInContext("__finishCell()", context);
      } catch (caught) {
        logs.push(`Final observation unavailable: ${caught.message}`);
      }
      return { value, error, steps: [...steps], logs: [...logs] };
    },
  };
}

function targetOf(steps, op, includes) {
  return steps.find(
    (step) => step.op === op && (includes == null || JSON.stringify(step).includes(includes)),
  );
}

test("browser.page(number), openTab then read, and the post-cell observation take a target key", async () => {
  const box = await realm(await sandboxSource());

  const evaluated = await box.cell(
    "return await browser.page(562429985).evaluate(() => 'marker-eval');",
  );
  assert.equal(
    evaluated.error,
    undefined,
    `${evaluated.error?.message}\n${evaluated.logs.join("\n")}`,
  );
  assert.equal(evaluated.value, "marker-eval");
  const evaluate = targetOf(evaluated.steps, "evaluate", "marker-eval");
  assert.ok(evaluate, "evaluate ran");
  assert.deepEqual(evaluate.target, KEY);
  const observe = evaluated.steps.find((step) => step.op === "observe" && step.delta === true);
  assert.ok(
    observe,
    `post-cell observation missing\n${JSON.stringify(evaluated.steps.map((step) => step.op))}`,
  );
  assert.equal(observe.pin, true);
  assert.equal(observe.kind, "semantic");
  assert.deepEqual(observe.target, KEY);
  assert.equal(
    evaluated.logs.some((line) => /INVALID_INPUT|Final observation unavailable/.test(line)),
    false,
    evaluated.logs.join("\n"),
  );

  const read = await box.cell(
    "const p = await browser.openTab('https://pixelscan.net/');\nreturn await p.read();",
  );
  assert.equal(read.error, undefined, `${read.error?.message}\n${read.logs.join("\n")}`);
  assert.equal(read.value.title, "Pixelscan");
  assert.match(read.value.markdown, /hello/);
  assert.ok(read.steps.some((step) => step.op === "openTab"));
  for (const step of read.steps) {
    if (step.target) assert.deepEqual(step.target, KEY, step.op);
  }
  assert.equal(
    read.logs.some((line) => /INVALID_INPUT|Final observation unavailable/.test(line)),
    false,
    read.logs.join("\n"),
  );
});

test("browser.page(id) binds the live run and incarnation after Chrome reuses a tab id", async () => {
  const OLD = { ...KEY, tabId: 42 };
  const GONE = { ...KEY, tabId: 7 };
  const NEW = {
    ...KEY,
    tabId: 42,
    browserRunId: "44444444-4444-4444-8444-444444444444",
    tabIncarnation: "55555555-5555-4555-8555-555555555555",
  };
  const box = await realm(await sandboxSource());
  try {
    listed = [
      { ...TAB, target: OLD, label: undefined },
      { ...TAB, target: GONE, label: undefined },
    ];
    const first = await box.cell("return (await browser.tabs()).length;");
    assert.equal(first.error, undefined, first.error?.message);
    listed = [{ ...TAB, target: NEW, label: undefined }];
    const second = await box.cell(
      "await browser.tabs();\nreturn await browser.page(42).evaluate(() => 'marker-eval');",
    );
    assert.equal(second.error, undefined, `${second.error?.message}\n${second.logs.join("\n")}`);
    assert.deepEqual(targetOf(second.steps, "evaluate", "marker-eval").target, NEW);
    const gone = await box.cell("return await browser.page(7).evaluate(() => 'marker-eval');");
    assert.match(String(gone.error?.message), /TARGET_LOST/);
  } finally {
    listed = null;
  }
});

test("openTab binds a tab whose incarnation is a nil or max UUID (both protocol-valid)", async () => {
  for (const tabIncarnation of [
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ]) {
    const box = await realm(await sandboxSource());
    const key = { ...KEY, tabIncarnation };
    openTabReply = { ...TAB, target: key };
    listed = [openTabReply];
    try {
      const opened = await box.cell(
        "page = await browser.openTab('https://pixelscan.net/');\nreturn [page.target.tabId, await page.evaluate(() => 'marker-eval')];",
      );
      assert.equal(
        opened.error,
        undefined,
        `${tabIncarnation}: ${opened.error?.message}\n${opened.logs.join("\n")}`,
      );
      assert.equal(opened.value?.[0], KEY.tabId);
      assert.equal(opened.value?.[1], "marker-eval");
      assert.deepEqual(targetOf(opened.steps, "evaluate", "marker-eval")?.target, key);
    } finally {
      openTabReply = null;
      listed = null;
    }
  }
});

test("bu.use re-lists when the cached target for a tab id is not a valid key", async () => {
  const box = await realm(await sandboxSource());
  const stale = { ...KEY, tabIncarnation: "" };
  listed = [{ ...TAB, target: stale }];
  const first = await box.cell("return (await browser.tabs()).length;");
  assert.equal(first.error, undefined, first.error?.message);
  listed = [{ ...TAB, target: KEY }];
  try {
    const used = await box.cell(
      `return await (await bu.use(${JSON.stringify(stale)})).evaluate(() => 'marker-eval');`,
    );
    assert.equal(used.error, undefined, `${used.error?.message}\n${used.logs.join("\n")}`);
    assert.equal(used.value, "marker-eval");
    assert.deepEqual(targetOf(used.steps, "evaluate", "marker-eval")?.target, KEY);
  } finally {
    listed = null;
  }
});

test("a target with a malformed run or incarnation id is re-bound from its tab id, not sent raw", async () => {
  const box = await realm(await sandboxSource());
  const stale = JSON.stringify({ ...KEY, browserRunId: "run-1", tabIncarnation: "" });
  const cell = await box.cell(
    `await browser.tabs();\nreturn await browser.page(${stale}).evaluate(() => 'marker-eval');`,
  );
  assert.equal(cell.error, undefined, `${cell.error?.message}\n${cell.logs.join("\n")}`);
  assert.deepEqual(targetOf(cell.steps, "evaluate", "marker-eval").target, KEY);
  for (const step of cell.steps) if (step.target) assert.deepEqual(step.target, KEY, step.op);
  const listed = await box.cell(
    `const tab = {target: ${stale}};\nreturn await browser.page(tab).evaluate(() => 'marker-eval');`,
  );
  assert.equal(listed.error, undefined, `${listed.error?.message}\n${listed.logs.join("\n")}`);
  assert.deepEqual(targetOf(listed.steps, "evaluate", "marker-eval").target, KEY);
});

test("page.click({role, name}) and page.click(page.getByRole(...)) resolve by role instead of INVALID_ELEMENT", async () => {
  const box = await realm(await sandboxSource());
  const shorthand = await box.cell(
    `const p = browser.page(562429985);\nreturn await p.click({role: 'button', name: 'Continue connecting app'});`,
  );
  assert.equal(
    shorthand.error,
    undefined,
    `${shorthand.error?.message}\n${shorthand.logs.join("\n")}`,
  );
  const step = targetOf(shorthand.steps, "click");
  assert.ok(step, "a click step was sent");
  assert.equal(step.element.kind, "locator");
  assert.equal(step.element.role, "button");
  assert.equal(step.element.name, "Continue connecting app");
  assert.equal(step.element.exact, true);

  const locator = await box.cell(
    `const p = browser.page(562429985);\nreturn await p.click(p.getByRole('button', {name: 'Save'}));`,
  );
  assert.equal(locator.error, undefined, `${locator.error?.message}\n${locator.logs.join("\n")}`);
  const viaLocator = targetOf(locator.steps, "click");
  assert.ok(viaLocator, "a click step was sent");
  assert.equal(viaLocator.element.role, "button");
  assert.equal(viaLocator.element.name, "Save");

  const getByRole = await box.cell(
    `const p = browser.page(562429985);\nreturn await p.getByRole('button', {name: 'Deny'}).click();`,
  );
  assert.equal(
    getByRole.error,
    undefined,
    `${getByRole.error?.message}\n${getByRole.logs.join("\n")}`,
  );
  assert.equal(targetOf(getByRole.steps, "click")?.element.name, "Deny");
});
