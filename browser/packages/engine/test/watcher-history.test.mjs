// watcher.history() in browser_code: the realm sends a watcherHistory request to the daemon and
// returns its structured entries; help('watchers') documents the exact signature.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserRealmServer } from "../dist/code-realm-server.js";

function harness() {
  const server = new BrowserRealmServer();
  const waits = new Map();
  const calls = [];
  const result = {
    watcher: { routineId: "r1", title: "Lamp price", name: "Lamp price", site: "shop.example" },
    kind: "entries",
    count: 1,
    entries: [
      {
        ts: 1700000000000,
        at: "2023-11-14T22:13:20.000Z",
        outcome: "fired",
        met: true,
        values: { price: 100 },
        diff: { price: { before: 120, after: 100 } },
      },
    ],
  };
  const socket = {
    readyState: 1,
    send(text) {
      const frame = JSON.parse(text);
      setImmediate(() => {
        if (frame.kind === "browser.realm.op.reply") return waits.get(frame.opId)?.(frame);
        if (frame.event.kind === "call") {
          calls.push(frame.event.request);
          const value = frame.event.request.watcherHistory
            ? { value: result }
            : { value: { ok: true } };
          server.handle(
            { kind: "browser.realm.event.reply", eventId: frame.eventId, value },
            socket,
          );
          return;
        }
        server.handle(
          { kind: "browser.realm.event.reply", eventId: frame.eventId, value: { ok: true } },
          socket,
        );
      });
    },
  };
  let sequence = 0;
  const cell = async (code) => {
    const opId = String(++sequence);
    const reply = new Promise((resolve) => waits.set(opId, resolve));
    server.handle(
      {
        kind: "browser.realm.op",
        opId,
        op: { kind: "cell", cellId: `c${++sequence}`, chatId: "watcher-history", code },
      },
      socket,
    );
    return (await reply).value;
  };
  return { cell, calls };
}

const { cell, calls } = harness();

test("watcher.history sends the watcher name and options to the daemon", async () => {
  const out = await cell(
    `await watcher.history('Lamp price', {limit: 5, since: '2026-12-01T00:00:00Z', until: 1700000000000, field: 'price', bucketMs: 60000, raw: false})`,
  );
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.value.count, 1);
  assert.equal(out.value.entries[0].values.price, 100);
  assert.deepEqual(calls.at(-1), {
    watcherHistory: "history",
    name: "Lamp price",
    limit: 5,
    since: "2026-12-01T00:00:00Z",
    until: 1700000000000,
    field: "price",
    bucketMs: 60000,
    raw: false,
  });
});

test("watcher.history needs a name and help('watchers') documents it", async () => {
  const bad = await cell(`await watcher.history('')`);
  assert.match(bad.error, /^INVALID_INPUT: watcher\.history\(name/);
  const help = await cell(`help('watchers')`);
  assert.match(help.value, /watcher\.history\(name/);
  assert.match(help.value, /graft watchers history/);
  assert.match(help.value, /redacted/i);
  assert.match(help.value, /90 days/);
});
