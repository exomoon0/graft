// The code-mode shape API contract: site.shape(define/inspect/list/delete) and
// siteMapper.call(..., {shape}) exist in the real realm, send the documented requests, and the
// help topics document the exact syntax (also checked by guidance-contract.test.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { HELP_TOPICS } from "../dist/code-api-help.js";
import { BrowserRealmServer } from "../dist/code-realm-server.js";

function reply(request) {
  if (request.shape) return { shape: request.shape };
  if (request.siteMapper) return { via: "siteMapper", ...request };
  return null;
}

function harness() {
  const server = new BrowserRealmServer();
  const waits = new Map();
  const calls = [];
  const socket = {
    readyState: 1,
    send(text) {
      const frame = JSON.parse(text);
      setImmediate(() => {
        if (frame.kind === "browser.realm.op.reply") return waits.get(frame.opId)?.(frame);
        if (frame.event.kind === "call") calls.push(frame.event.request);
        const value =
          frame.event.kind === "call" ? { value: reply(frame.event.request) } : { ok: true };
        server.handle({ kind: "browser.realm.event.reply", eventId: frame.eventId, value }, socket);
      });
    },
  };
  let sequence = 0;
  const op = (body) =>
    new Promise((resolve) => {
      const opId = String(++sequence);
      waits.set(opId, resolve);
      server.handle({ kind: "browser.realm.op", opId, op: body }, socket);
    });
  const cell = async (code) =>
    (await op({ kind: "cell", cellId: `c${++sequence}`, chatId: "shapes", code })).value;
  return { cell, calls };
}

const { cell, calls } = harness();
const shapeCalls = () => calls.filter((call) => call && call.shape).map((call) => call.shape);
const mappedCalls = () => calls.filter((call) => call && call.siteMapper === "call");

test("site.shape and siteMapper.call(..., {shape}) exist and send the documented requests", async () => {
  const present = await cell(
    `[typeof site.shape, typeof site.shape.set, typeof site.shape.get, typeof site.shape.list, typeof site.shape.delete, typeof siteMapper.call]`,
  );
  assert.equal(present.error, undefined, present.error);
  assert.deepEqual(present.value, [
    "function",
    "function",
    "function",
    "function",
    "function",
    "function",
  ]);

  const saved = await cell(
    `await site.shape.set('listItems', 'compact', {id: 'id', title: 'items.*.name'}, {site: 'shop.example'})`,
  );
  assert.equal(saved.error, undefined, saved.error);
  assert.deepEqual(shapeCalls().at(-1), {
    action: "set",
    site: "shop.example",
    operation: "listItems",
    name: "compact",
    fields: { id: "id", title: "items.*.name" },
  });

  const called = await cell(
    `await site.shape('listItems', 'compact', {id: 'id'}, {site: 'shop.example'})`,
  );
  assert.equal(called.error, undefined, called.error);
  assert.equal(shapeCalls().at(-1).action, "set");
  const inspected = await cell(
    `await site.shape('listItems', 'compact', undefined, {site: 'shop.example'})`,
  );
  assert.equal(inspected.error, undefined, inspected.error);
  assert.deepEqual(shapeCalls().at(-1), {
    action: "get",
    site: "shop.example",
    operation: "listItems",
    name: "compact",
  });
  const bound = await cell(`await site.shape.get('listItems', 'compact', {site: 'shop.example'})`);
  assert.equal(bound.error, undefined, bound.error);
  assert.equal(shapeCalls().at(-1).action, "get");
  const listed = await cell(`await site.shape.list('listItems', {site: 'shop.example'})`);
  assert.equal(listed.error, undefined, listed.error);
  assert.deepEqual(shapeCalls().at(-1), {
    action: "list",
    site: "shop.example",
    operation: "listItems",
  });
  const deleted = await cell(
    `await site.shape.delete('listItems', 'compact', {site: 'shop.example'})`,
  );
  assert.equal(deleted.error, undefined, deleted.error);
  assert.deepEqual(shapeCalls().at(-1), {
    action: "delete",
    site: "shop.example",
    operation: "listItems",
    name: "compact",
  });

  await cell(`await siteMapper.call('shop.example', 'listItems', {q: 'lamp'}, {shape: 'compact'})`);
  assert.deepEqual(mappedCalls().at(-1), {
    siteMapper: "call",
    site: "shop.example",
    operation: "listItems",
    params: { q: "lamp" },
    shape: "compact",
  });
  await cell(
    `await siteMapper.call({site: 'shop.example', operation: 'listItems', params: {q: 'lamp'}, shape: 'compact'})`,
  );
  assert.deepEqual(mappedCalls().at(-1), {
    siteMapper: "call",
    site: "shop.example",
    operation: "listItems",
    params: { q: "lamp" },
    shape: "compact",
  });
});

test("help topics document the exact site.shape and siteMapper.call shape syntax", () => {
  for (const topic of ["api", "sites"]) {
    const text = HELP_TOPICS[topic];
    assert.ok(text, `${topic} topic exists`);
    assert.match(text, /site\.shape\.set\(/);
    assert.match(text, /site\.shape\.get/);
    assert.match(text, /site\.shape\.list/);
    assert.match(text, /site\.shape\.delete/);
    assert.match(text, /siteMapper\.call\([^)]*\{shape:/);
    assert.match(text, /graft sites shape/);
    assert.match(text, /--shape/);
  }
});
