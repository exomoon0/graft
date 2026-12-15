// The live trigger bridge, end to end with fakes: stored triggers load at start, the file watch
// picks up creates/deletes live, forwarded events match and dispatch (webhook or --run cell),
// and the loop guards swallow extension pages, refires inside the dedupe window, and matches
// that arrive while the same trigger is already firing. No browser, no network.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTrigger, deleteTrigger } from "@graft/location";
import { TriggerBridge, readTriggerEvent } from "../dist/trigger-bridge.js";

async function tempDir() {
  return join(await mkdtemp(join(tmpdir(), "graft-bridge-")), "data");
}

function harness(dataDirectory, extras = {}) {
  const broadcasts = [];
  const runs = [];
  const posts = [];
  const errors = [];
  let now = 1_000_000;
  const bridge = new TriggerBridge({
    dataDirectory,
    broadcast: (message) => broadcasts.push(message),
    runCell:
      extras.runCell ??
      (async (trigger, code, event) => {
        runs.push({ triggerId: trigger.id, code, event });
        return "ran";
      }),
    fetchFn: async (url, init) => {
      posts.push({ url, init });
      return { status: 204 };
    },
    now: () => now,
    logError: (line) => errors.push(line),
    ...(extras.dedupeMs ? { dedupeMs: extras.dedupeMs } : {}),
    ...(extras.logError ? { logError: extras.logError } : {}),
  });
  return {
    bridge,
    broadcasts,
    runs,
    posts,
    errors,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("a forwarded url event fires its webhook trigger; a miss fires nothing", async () => {
  const dataDirectory = await tempDir();
  const trigger = await createTrigger(
    { on: "url", match: "checkout", webhook: "https://hooks.example.test/t" },
    dataDirectory,
  );
  const h = harness(dataDirectory);
  assert.deepEqual(await h.bridge.start(), ["url"]);
  assert.deepEqual(h.broadcasts, [{ kind: "graft.trigger.sync", kinds: ["url"] }]);

  const miss = await h.bridge.receive({ kind: "url", url: "https://s.test/cart", tabId: 3 });
  assert.deepEqual(miss, { accepted: true, fired: [], suppressed: [] });
  assert.equal(h.posts.length, 0);

  const hit = await h.bridge.receive({
    kind: "url",
    url: "https://s.test/checkout/pay?token=zzz",
    tabId: 3,
  });
  assert.equal(hit.accepted, true);
  assert.equal(hit.fired.length, 1);
  assert.equal(hit.fired[0].triggerId, trigger.id);
  assert.equal(hit.fired[0].outcome.ok, true);
  assert.equal(h.posts.length, 1);
  const body = JSON.parse(h.posts[0].init.body);
  assert.equal(body.triggerId, trigger.id);
  assert.equal(body.event.url.includes("token"), false);
  h.bridge.close();
});

test("a --run trigger runs through the bridge's cell runner on a dom match", async () => {
  const dataDirectory = await tempDir();
  await createTrigger({ on: "dom", match: "re:In stock", run: "return page.url()" }, dataDirectory);
  const h = harness(dataDirectory);
  await h.bridge.start();
  const result = await h.bridge.receive({
    kind: "dom",
    url: "https://s.test/item",
    text: "In stock now",
  });
  assert.equal(result.fired.length, 1);
  assert.equal(result.fired[0].outcome.via, "run");
  assert.deepEqual(
    h.runs.map((r) => r.code),
    ["return page.url()"],
  );
  h.bridge.close();
});

test("a live url match executes --run with the event (tab) in hand; failures log cleanly", async () => {
  const dataDirectory = await tempDir();
  const trigger = await createTrigger(
    { on: "url", match: "checkout", run: "markDone()" },
    dataDirectory,
  );
  const seen = [];
  const h = harness(dataDirectory, {
    runCell: async (record, code, event) => {
      seen.push({ id: record.id, code, tabId: event?.tabId, url: event?.url });
      return "done";
    },
  });
  await h.bridge.start();
  const hit = await h.bridge.receive({
    kind: "url",
    url: "https://s.test/checkout/pay",
    tabId: 42,
  });
  assert.equal(hit.fired.length, 1);
  assert.equal(hit.fired[0].outcome.ok, true);
  assert.equal(hit.fired[0].outcome.via, "run");
  // The cell runner gets the event, so it can pin itself to the browser owning tab 42
  // instead of failing AMBIGUOUS_BROWSER when a second browser is connected.
  assert.deepEqual(seen, [
    { id: trigger.id, code: "markDone()", tabId: 42, url: "https://s.test/checkout/pay" },
  ]);
  assert.deepEqual(h.errors, [], "a successful firing logs nothing");
  h.bridge.close();
});

test("a failing --run is logged as one clean line and still reports its outcome", async () => {
  const dataDirectory = await tempDir();
  const trigger = await createTrigger(
    { on: "url", match: "checkout", run: "boom()" },
    dataDirectory,
  );
  const h = harness(dataDirectory, {
    runCell: async () => {
      throw new Error("AMBIGUOUS_BROWSER: pick one\nsecond line");
    },
  });
  await h.bridge.start();
  const hit = await h.bridge.receive({
    kind: "url",
    url: "https://s.test/checkout/pay",
    tabId: 7,
  });
  assert.equal(hit.accepted, true);
  assert.equal(hit.fired.length, 1);
  assert.equal(hit.fired[0].outcome.ok, false);
  assert.equal(hit.fired[0].outcome.via, "run");
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], new RegExp(`trigger ${trigger.id} run failed: AMBIGUOUS_BROWSER`));
  assert.ok(!h.errors[0].includes("\n"), "one line, no stack trace");
  h.bridge.close();
});

test("a dom selector match fires on an inserted empty element (no text change)", async () => {
  const dataDirectory = await tempDir();
  await createTrigger({ on: "dom", match: ".gauntlet-dom-hit", run: "hit()" }, dataDirectory);
  const h = harness(dataDirectory);
  await h.bridge.start();
  // The page text did not change; only the added-element selector names the insertion.
  const miss = await h.bridge.receive({
    kind: "dom",
    url: "https://s.test/item",
    text: "Hello",
    selector: "div.other",
  });
  assert.equal(miss.fired.length, 0);
  const hit = await h.bridge.receive({
    kind: "dom",
    url: "https://s.test/item",
    text: "Hello",
    selector: "div.gauntlet-dom-hit",
  });
  assert.equal(hit.fired.length, 1);
  assert.deepEqual(
    h.runs.map((r) => r.code),
    ["hit()"],
  );
  // Selector-only events (empty page text) match too.
  h.advance(2000);
  const bare = await h.bridge.receive({
    kind: "dom",
    url: "https://s.test/item",
    selector: "div.gauntlet-dom-hit",
  });
  assert.equal(bare.accepted, true);
  assert.equal(bare.fired.length, 1);
  h.bridge.close();
});

test("loop guards: extension pages rejected, in-flight and dedupe-window refires suppressed", async () => {
  const dataDirectory = await tempDir();
  await createTrigger({ on: "url", match: "s.test", run: "go()" }, dataDirectory);
  let releaseRun;
  const runs = [];
  const h = harness(dataDirectory, {
    runCell: (trigger, code) =>
      new Promise((resolve) => {
        runs.push({ triggerId: trigger.id, code });
        releaseRun = () => resolve("done");
      }),
  });
  await h.bridge.start();

  const own = await h.bridge.receive({ kind: "url", url: "chrome-extension://abc/page.html" });
  assert.deepEqual(own, { accepted: false, fired: [], suppressed: [] });

  const event = { kind: "url", url: "https://s.test/checkout" };
  const first = h.bridge.receive(event);
  const second = await h.bridge.receive(event);
  assert.deepEqual(second.suppressed.length, 1);
  releaseRun();
  const firstResult = await first;
  assert.equal(firstResult.fired.length, 1);
  assert.equal(runs.length, 1);

  // Same subject inside the dedupe window: suppressed. Past it: fires again.
  const third = await h.bridge.receive(event);
  assert.equal(third.fired.length, 0);
  assert.equal(third.suppressed.length, 1);
  h.advance(1500);
  const fourth = h.bridge.receive(event);
  releaseRun();
  assert.equal((await fourth).fired.length, 1);
  assert.equal(runs.length, 2);
  h.bridge.close();
});

test("stored triggers survive a restart; delete stops firing after reload", async () => {
  const dataDirectory = await tempDir();
  const trigger = await createTrigger(
    { on: "download", match: "*.pdf", webhook: "https://hooks.example.test/t" },
    dataDirectory,
  );
  const event = { kind: "download", filename: "invoice.pdf", url: "https://s.test/x?a=1" };

  const first = harness(dataDirectory);
  await first.bridge.start();
  assert.equal((await first.bridge.receive(event)).fired.length, 1);
  first.bridge.close();

  const second = harness(dataDirectory);
  assert.deepEqual(await second.bridge.start(), ["download"]);
  assert.equal((await second.bridge.receive(event)).fired.length, 1);
  assert.equal(await deleteTrigger(trigger.id, dataDirectory), true);
  await second.bridge.reload();
  assert.deepEqual(second.broadcasts.at(-1), { kind: "graft.trigger.sync", kinds: [] });
  assert.equal((await second.bridge.receive(event)).fired.length, 0);
  second.bridge.close();
});

test("the file watch syncs a trigger created after the bridge started", async () => {
  const dataDirectory = await tempDir();
  const h = harness(dataDirectory);
  assert.deepEqual(await h.bridge.start(), []);
  await createTrigger({ on: "ws", match: "price", run: "tick()" }, dataDirectory);
  for (let i = 0; i < 100 && !h.bridge.enabledKinds().includes("ws"); i++)
    await new Promise((done) => setTimeout(done, 25));
  assert.deepEqual(h.bridge.enabledKinds(), ["ws"]);
  const result = await h.bridge.receive({
    kind: "ws",
    url: "wss://s.test/live",
    payload: "price 42",
  });
  assert.equal(result.fired.length, 1);
  h.bridge.close();
});

test("readTriggerEvent bounds fields and rejects non-web subjects", () => {
  assert.equal(readTriggerEvent({ kind: "poke" }), undefined);
  assert.equal(readTriggerEvent({ kind: "url", url: "chrome://extensions" }), undefined);
  assert.equal(readTriggerEvent({ kind: "dom", url: "https://s.test", text: 42 })?.text, undefined);
  const ws = readTriggerEvent({ kind: "ws", url: "javascript:alert(1)", payload: "x" });
  assert.equal(ws, undefined);
  const event = readTriggerEvent({
    kind: "ws",
    url: "wss://s.test/live?token=secret",
    payload: "p".repeat(5000),
    tabId: 7,
  });
  assert.equal(event?.payload.length, 1000);
  assert.equal(event?.tabId, 7);
});
