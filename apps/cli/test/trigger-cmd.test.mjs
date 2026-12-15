// graft trigger: pattern semantics (substring / glob / re:), store create/list/delete, and
// dispatch (webhook POST with a fake fetch, --run with a fake runner). No browser, no network.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dispatchTrigger, deliverTriggerWebhook } from "../dist/trigger-dispatch.js";
import { matchesTrigger, patternMatches } from "../dist/trigger-match.js";
import { createTrigger, deleteTrigger, loadTriggers } from "../dist/trigger-store.js";

async function tempDataDir() {
  return join(await mkdtemp(join(tmpdir(), "graft-trigger-")), "data");
}

test("patterns: substring, anchored glob, and re: regex", () => {
  assert.equal(patternMatches("checkout", "https://shop.example/checkout/pay"), true);
  assert.equal(patternMatches("checkout", "https://shop.example/cart"), false);
  assert.equal(patternMatches("https://*.example.com/*", "https://a.example.com/x"), true);
  assert.equal(
    patternMatches("https://*.example.com/*", "https://a.example.com.evil.test/x"),
    false,
  );
  assert.equal(
    patternMatches("re:^https://(www\\.)?example\\.com/", "https://www.example.com/a"),
    true,
  );
  assert.equal(
    patternMatches("re:^https://(www\\.)?example\\.com/", "https://other.example.com/a"),
    false,
  );
  assert.equal(patternMatches("re:([", "anything"), false);
});

test("matching needs the event kind and the pattern", () => {
  const urlTrigger = { on: "url", match: "checkout" };
  assert.equal(matchesTrigger(urlTrigger, { kind: "url", url: "https://s.test/checkout" }), true);
  assert.equal(
    matchesTrigger(urlTrigger, { kind: "download", url: "https://s.test/checkout" }),
    false,
  );
  assert.equal(
    matchesTrigger(
      { on: "download", match: "*.pdf" },
      { kind: "download", filename: "invoice.pdf", url: "https://s.test/x" },
    ),
    true,
  );
  assert.equal(
    matchesTrigger(
      { on: "ws", match: "re:price.*\\d+" },
      { kind: "ws", url: "https://s.test/socket", payload: "price 42" },
    ),
    true,
  );
});

test("create validates, persists, lists and deletes", async () => {
  const dataDir = await tempDataDir();
  await assert.rejects(
    createTrigger({ on: "url", match: "x", run: "1", webhook: "https://h.test/x" }, dataDir),
    /not both/,
  );
  await assert.rejects(createTrigger({ on: "url", match: "x" }, dataDir), /--run/);
  await assert.rejects(createTrigger({ on: "bogus", match: "x", run: "1" }, dataDir), /--on takes/);
  await assert.rejects(
    createTrigger({ on: "url", match: "re:([", run: "1" }, dataDir),
    /does not compile/,
  );
  await assert.rejects(
    createTrigger({ on: "url", match: "x", webhook: "ftp://h.test/x" }, dataDir),
    /http\(s\)/,
  );
  const created = await createTrigger(
    { on: "url", match: "checkout", webhook: "https://hooks.example.test/t" },
    dataDir,
  );
  assert.ok(created.id);
  assert.deepEqual(
    (await loadTriggers(dataDir)).map((t) => t.id),
    [created.id],
  );
  assert.equal(await deleteTrigger(created.id, dataDir), true);
  assert.equal(await deleteTrigger(created.id, dataDir), false);
  assert.deepEqual(await loadTriggers(dataDir), []);
});

test("a matching webhook trigger POSTs the bounded event and reports non-2xx", async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    return { status: 204 };
  };
  const trigger = {
    id: "t1",
    on: "download",
    match: "*.pdf",
    webhook: "https://hooks.example.test/t",
    createdAt: "2026-12-15T00:00:00.000Z",
  };
  const outcome = await dispatchTrigger(
    trigger,
    { kind: "download", filename: "a.pdf", url: "https://s.test/a.pdf?token=zzz" },
    { fetchFn },
  );
  assert.equal(outcome.matched, true);
  assert.equal(outcome.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.headers["X-Graft-Trigger"], "t1");
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.triggerId, "t1");
  assert.equal(body.event.filename, "a.pdf");
  assert.equal(body.event.url.includes("token"), false);
  assert.equal("run" in body, false);

  const failing = await deliverTriggerWebhook(
    trigger,
    { kind: "download", filename: "a.pdf" },
    { fetchFn: async () => ({ status: 500 }) },
  );
  assert.equal(failing.ok, false);
  assert.match(failing.error ?? "", /HTTP 500/);
});

test("a --run trigger executes its code through the injected runner; a miss costs nothing", async () => {
  const ran = [];
  const trigger = {
    id: "t2",
    on: "dom",
    match: "re:In stock",
    run: "return page.url()",
    createdAt: "2026-12-15T00:00:00.000Z",
  };
  const hit = await dispatchTrigger(
    trigger,
    { kind: "dom", text: "In stock now" },
    { runCode: async (code) => (ran.push(code), "ran") },
  );
  assert.equal(hit.ok, true);
  assert.deepEqual(ran, ["return page.url()"]);
  const miss = await dispatchTrigger(
    trigger,
    { kind: "dom", text: "Sold out" },
    { runCode: async (code) => (ran.push(code), "ran") },
  );
  assert.deepEqual(miss, { matched: false, ok: false });
  assert.equal(ran.length, 1);
});
