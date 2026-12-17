// Behavioural tests for the pooled tab runner and page.read's own limits: the runtime code is
// executed against fake pages and a fake base instead of matching strings in the source.
import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { browserDataApi } from "../dist/code-api-data.js";
import { browserReadApi } from "../dist/code-api-read.js";

test("a pool whose tab dies closes it and opens a fresh one for the retry", async () => {
  const opened = [];
  const browser = {
    openTab: async (url) => {
      const index = opened.length;
      const page = {
        index,
        url,
        closed: false,
        status: async () => 200,
        goto: async (next) => {
          page.url = next;
        },
        close: async () => {
          page.closed = true;
        },
      };
      opened.push(page);
      return page;
    },
  };
  const context = vm.createContext({ URL, Date, Math, Promise, Error, browser });
  vm.runInContext(browserDataApi, context);
  const results = await context.__pool(
    ["https://shop.test/one"],
    async (page) => {
      if (page.index === 0) throw Error("TARGET_LOST: the tab was closed");
      return page.url;
    },
    { retries: 1, concurrency: 1 },
  );
  assert.equal(opened.length, 2, "the dead tab is replaced instead of reused");
  assert.equal(opened[0].closed, true, "the dead tab is closed, not leaked");
  assert.equal(results[0].ok, true);
  assert.equal(results[0].value, "https://shop.test/one");
});

test("a pool publishes each finished value while the rest are still running", async () => {
  const browser = {
    openTab: async (url) => {
      const page = {
        url,
        status: async () => 200,
        goto: async (next) => {
          page.url = next;
        },
        close: async () => undefined,
      };
      return page;
    },
  };
  const context = vm.createContext({ URL, Date, Math, Promise, Error, browser });
  vm.runInContext(browserDataApi, context);
  const snapshots = [];
  await context.__pool(
    ["https://shop.test/a", "https://shop.test/b", "https://shop.test/c"],
    async (page) => page.url,
    {
      concurrency: 1,
      retries: 0,
      onProgress: (done) => snapshots.push({ done, partial: context.__partialValue?.slice() }),
    },
  );
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.done),
    [1, 2, 3],
  );
  assert.equal(snapshots[0].partial[0].ok, true, "the first result is published mid-pool");
  assert.equal(snapshots[0].partial[1], undefined, "later items are still empty at that point");
  assert.equal(snapshots[1].partial[1].ok, true);
  assert.equal(context.__partialValue.length, 3);
});

const BATCH = {
  expand: { clicked: [], skipped: [] },
  wait: { settled: true },
  markdown: {
    markdown: "# Shop\n\nA shop page with enough text that no accessibility fallback is needed.",
    partial: false,
    notes: [],
    chars: 76,
  },
  title: "Shop",
  url: "https://shop.test/",
  data: { notes: [], partial: false },
  probe: { rows: 0, scrollers: 0, frames: 0, bodyChars: 76, shadows: [] },
};

function readContext(delayMs = 0) {
  const context = vm.createContext({
    URL,
    Date,
    Math,
    Promise,
    Error,
    String,
    JSON,
    setTimeout,
    clearTimeout,
    __key: () => "tab-1|https://shop.test/",
    __tabs: new Map([["tab-1", { url: "https://shop.test/" }]]),
    __noteRead: () => undefined,
    __call: () => Promise.resolve(null),
    __shapePageData: async (_base, data) => data,
    __cleanMarkdownLinks: (markdown) => markdown,
    artifact: async () => null,
  });
  vm.runInContext(browserDataApi, context);
  vm.runInContext(browserReadApi, context);
  const base = {
    peek: async () => {
      if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
      return BATCH;
    },
    inspect: async () => ({ url: "https://shop.test/", title: "Shop", text: "A shop page" }),
    summary: async () => "",
  };
  return { context, base, target: { tabId: 1 } };
}

test("page.read stops a read loop after four reads and returns the last one as partial", async () => {
  const { context, base, target } = readContext();
  let last;
  for (let times = 0; times < 5; times++)
    last = await context.__pageRead(base, target, { expand: false, frames: false });
  assert.equal(last.loop, true);
  assert.equal(last.partial, true);
  assert.match(String(last.markdown), /A shop page/);
  assert.ok(
    last.notes.some((note) => /stopped: this page was read 5 times in one cell/.test(note)),
    JSON.stringify(last.notes),
  );
});

test("page.read returns partial content and says so when its time budget runs out", async () => {
  const { context, base, target } = readContext(600);
  const result = await context.__pageRead(base, target, {
    expand: false,
    frames: false,
    timeMs: 1,
  });
  assert.equal(result.partial, true);
  assert.match(String(result.markdown), /A shop page/);
  assert.ok(
    result.notes.some((note) => /time budget|visible text/i.test(note)),
    JSON.stringify(result.notes),
  );
});
