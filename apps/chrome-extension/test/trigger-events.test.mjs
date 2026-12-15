// The worker-side trigger shapes: browser events become forwardable trigger events, web pages
// only. Bundled from source like self-reload.test.mjs; no Chrome is launched.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

async function load() {
  const directory = await mkdtemp(join(tmpdir(), "graft-trigger-events-"));
  const outfile = join(directory, "trigger-events.mjs");
  await build({
    entryPoints: [
      new URL("../src/trigger-events.ts", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"),
    ],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  return import(pathToFileURL(outfile).href);
}

const {
  domTriggerData,
  downloadTriggerEvent,
  installDomObserverPage,
  parseTriggerSync,
  urlTriggerEvent,
  wsTriggerEvent,
} = await load();

test("url events need a web navigation", () => {
  assert.deepEqual(urlTriggerEvent(4, { url: "https://s.test/checkout" }), {
    kind: "url",
    url: "https://s.test/checkout",
    tabId: 4,
  });
  assert.equal(urlTriggerEvent(4, {}), undefined);
  assert.equal(urlTriggerEvent(4, { url: "chrome-extension://abc/popup.html" }), undefined);
  assert.equal(urlTriggerEvent(4, { url: "chrome://newtab/" }), undefined);
});

test("download events take the basename and the final URL", () => {
  assert.deepEqual(
    downloadTriggerEvent({
      filename: "/Users/x/Downloads/invoice.pdf",
      finalUrl: "https://s.test/invoice.pdf",
      mimeType: "application/pdf",
    }),
    {
      kind: "download",
      filename: "invoice.pdf",
      url: "https://s.test/invoice.pdf",
      mimeType: "application/pdf",
    },
  );
  assert.equal(downloadTriggerEvent({}), undefined);
});

test("ws events are received frames only, payload bounded", () => {
  const frame = { kind: "ws", direction: "received", url: "wss://s.test/live", data: '{"p":1}' };
  assert.deepEqual(wsTriggerEvent(2, frame), {
    kind: "ws",
    url: "wss://s.test/live",
    payload: '{"p":1}',
    tabId: 2,
  });
  assert.equal(wsTriggerEvent(2, { ...frame, direction: "sent" }), undefined);
  assert.equal(wsTriggerEvent(2, { ...frame, kind: "sse" }), undefined);
  assert.equal(wsTriggerEvent(2, { ...frame, data: "x".repeat(5000) }).payload.length, 1000);
});

test("dom messages must come from our own content script on a web tab", () => {
  const sender = { id: "me", tab: { url: "https://s.test/item", id: 9 }, url: "" };
  assert.deepEqual(
    domTriggerData({ kind: "graft.native.dom-trigger", text: "In stock" }, sender, "me"),
    {
      kind: "dom",
      url: "https://s.test/item",
      text: "In stock",
      tabId: 9,
    },
  );
  assert.equal(
    domTriggerData(
      { kind: "graft.native.dom-trigger", text: "x" },
      { ...sender, id: "other" },
      "me",
    ),
    undefined,
  );
  assert.equal(
    domTriggerData(
      { kind: "graft.native.dom-trigger", text: "x" },
      { id: "me", tab: { url: "chrome://newtab/", id: 1 }, url: "" },
      "me",
    ),
    undefined,
  );
  assert.equal(
    domTriggerData({ kind: "graft.native.dom-trigger", text: "" }, sender, "me"),
    undefined,
  );
  // An inserted empty element changes no text: a selector-only message still forwards.
  assert.deepEqual(
    domTriggerData(
      { kind: "graft.native.dom-trigger", selector: "div.gauntlet-dom-hit" },
      sender,
      "me",
    ),
    { kind: "dom", url: "https://s.test/item", selector: "div.gauntlet-dom-hit", tabId: 9 },
  );
  assert.deepEqual(
    domTriggerData(
      { kind: "graft.native.dom-trigger", text: "In stock", selector: "span.new-hit" },
      sender,
      "me",
    ),
    {
      kind: "dom",
      url: "https://s.test/item",
      text: "In stock",
      selector: "span.new-hit",
      tabId: 9,
    },
  );
});

class FakeElement {
  constructor(tag, options = {}) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.id = options.id ?? "";
    this.className = options.className ?? "";
    this.children = options.children ?? [];
  }
  closest() {
    return null;
  }
  querySelectorAll() {
    return this.children;
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.root = null;
    FakeMutationObserver.all.push(this);
  }
  observe(root) {
    this.root = root;
  }
  disconnect() {
    this.root = null;
  }
}
FakeMutationObserver.all = [];

/** A fake page in a vm: the serialized observer runs exactly as chrome.scripting sends it. */
function fakeObserverPage() {
  FakeMutationObserver.all = [];
  const messages = [];
  const timers = new Map();
  let nextTimer = 1;
  const documentElement = new FakeElement("html");
  const body = { innerText: "Hello" };
  const sandbox = {
    document: { documentElement, body },
    chrome: {
      runtime: {
        sendMessage: (message) => {
          messages.push(message);
          return Promise.resolve();
        },
      },
    },
    MutationObserver: FakeMutationObserver,
    Element: FakeElement,
    setTimeout: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const install = () => vm.runInContext(`(${String(installDomObserverPage)})()`, context);
  const flush = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const fn of pending) fn();
  };
  const mutate = (record) => {
    FakeMutationObserver.all[0].callback([record]);
    flush();
  };
  return { messages, documentElement, body, install, flush, mutate };
}

test("the page observer reports an empty inserted element by selector", () => {
  const fake = fakeObserverPage();
  fake.install();
  assert.equal(FakeMutationObserver.all.length, 1);
  assert.equal(FakeMutationObserver.all[0].root, fake.documentElement);
  assert.deepEqual(JSON.parse(JSON.stringify(fake.messages)), [
    { kind: "graft.native.dom-trigger", text: "Hello", selector: "" },
  ]);
  // 700ms-after-load style insertion of an EMPTY element: innerText is unchanged, so the old
  // text-only observer deduped this away. The descriptor must ride along as the selector.
  const hit = new FakeElement("div", { className: "gauntlet-dom-hit" });
  fake.mutate({ type: "childList", target: fake.body, addedNodes: [hit] });
  assert.equal(fake.messages.length, 2);
  assert.equal(fake.messages[1].text, "Hello");
  assert.match(fake.messages[1].selector, /div\.gauntlet-dom-hit/);
});

test("re-injection re-arms the one observer; later insertions and attributes still report", () => {
  const fake = fakeObserverPage();
  fake.install();
  fake.install();
  assert.equal(FakeMutationObserver.all.length, 1, "re-arm reuses the one observer");
  fake.flush();
  const later = new FakeElement("span", { className: "second-hit", id: "later" });
  fake.mutate({ type: "childList", target: fake.body, addedNodes: [later] });
  assert.match(fake.messages.at(-1).selector, /span#later\.second-hit/);
  const existing = new FakeElement("div", { className: "now-hit" });
  fake.mutate({ type: "attributes", target: existing, addedNodes: [] });
  assert.match(fake.messages.at(-1).selector, /div\.now-hit/);
});

test("sync frames keep only known kinds", () => {
  assert.deepEqual(
    parseTriggerSync({ kind: "graft.trigger.sync", kinds: ["url", "bogus", "ws"] }),
    ["url", "ws"],
  );
  assert.deepEqual(parseTriggerSync({ kind: "graft.trigger.sync", kinds: [] }), []);
  assert.equal(parseTriggerSync({ kind: "browser.tidy" }), undefined);
  assert.equal(parseTriggerSync(null), undefined);
});
