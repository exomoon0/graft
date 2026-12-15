// The worker-side trigger shapes: browser events become forwardable trigger events, web pages
// only. Bundled from source like self-reload.test.mjs; no Chrome is launched.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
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

const { domTriggerData, downloadTriggerEvent, parseTriggerSync, urlTriggerEvent, wsTriggerEvent } =
  await load();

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
