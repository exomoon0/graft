import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AuthHelloSchema,
  BrowserInventoryDeltaMessageSchema,
  BrowserInventoryFullSchema,
  NativeBootstrapResponseSchema,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { GrantAuthority } from "../dist/grant-authority.js";
import { fullInventoryAction, shouldConnect } from "../dist/native-executor-messages.js";

const origin = "chrome-extension://npcdopokfkpfmepknhoecppgdgmkmihh";
const clientInstanceId = "091b9308-1ee9-420e-b71f-a564a5a27701";
const browserRunId = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const otherChatId = "005cfe90-b334-4b04-bb8e-e50b091f2fe5";

test("bootstrap endpoints require an explicit bounded loopback port and fixed path", () => {
  const response = (endpoint) => ({
    kind: "native.bootstrap.result",
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    ok: true,
    endpoint,
    connectionGrant: "A".repeat(43),
    expiresAt: Date.now() + 5000,
    daemonProtocolVersion: SUPPORTED_PROTOCOL_VERSION,
  });
  assert.equal(
    NativeBootstrapResponseSchema.safeParse(response("ws://127.0.0.1:49152/graft/v1")).success,
    true,
  );
  for (const endpoint of [
    "ws://127.0.0.1/graft/v1",
    "ws://127.0.0.1:0/graft/v1",
    "ws://127.0.0.1:65536/graft/v1",
    "ws://user@127.0.0.1:49152/graft/v1",
    "ws://127.0.0.1:49152/graft/v1?grant=secret",
    "ws://localhost:49152/graft/v1",
  ])
    assert.equal(
      NativeBootstrapResponseSchema.safeParse(response(endpoint)).success,
      false,
      endpoint,
    );
});

test("executor grants expire, bind identity, reject role substitution, and cannot replay", () => {
  let now = 1_000;
  const grants = new GrantAuthority(origin, () => now);
  const issued = grants.issueExecutor(clientInstanceId, browserRunId);
  const hello = (token, overrides = {}) =>
    AuthHelloSchema.parse({
      kind: "auth.hello",
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      role: "extension-executor",
      clientInstanceId,
      browserRunId,
      connectionGrant: token,
      ...overrides,
    });

  assert.equal(
    grants.consume(origin, hello(issued.token, { browserRunId: otherChatId })).ok,
    false,
  );
  assert.equal(
    grants.consume(origin, hello(issued.token)).ok,
    false,
    "a failed attempt consumes the token",
  );

  const roleGrant = grants.issueExecutor(clientInstanceId, browserRunId);
  const wrongRole = hello(roleGrant.token, { role: "ui", pageInstanceId: randomUUID() });
  assert.deepEqual(grants.consume(origin, wrongRole), { ok: false, code: "ROLE_NOT_ALLOWED" });

  const expired = grants.issueExecutor(clientInstanceId, browserRunId);
  now += 15_001;
  assert.deepEqual(grants.consume(origin, hello(expired.token)), {
    ok: false,
    code: "GRANT_EXPIRED",
  });
});

test("a duplicate inventory is acknowledged and is not a reason to close the socket", () => {
  assert.equal(fullInventoryAction(true, "duplicate"), "duplicate");
  assert.equal(fullInventoryAction(true, undefined), "reject");
  assert.equal(fullInventoryAction(false, "duplicate"), "reject");
  assert.equal(fullInventoryAction(true, { kind: "browser.inventory.full" }), "apply");
});

test("a repeated full inventory is a duplicate and does not replace the snapshot", () => {
  const { registry, full } = inventoryFixture();
  assert.equal(registry.applyFull(full).generation, 1);
  assert.equal(registry.applyFull(full), "duplicate");
  assert.equal(registry.get(clientInstanceId).generation, 1);
  assert.equal(registry.applyFull({ ...full, generation: 2 }).generation, 2);
});

test("inventory generations replace atomically and deltas preserve navigation identity", () => {
  const { registry, full, tab, target } = inventoryFixture();
  assert.ok(registry.applyFull(full));
  assert.equal(
    registry.applyFull({ ...full, generation: 2, tabs: [{ ...tab, windowId: 8 }] }),
    undefined,
  );
  assert.equal(registry.get(clientInstanceId).generation, 1);
  const navigated = { ...tab, url: "https://example.test/two", title: "Two", documentEpoch: 1 };
  assert.deepEqual(registry.applyDelta(tabUpsert(2, navigated)), {
    applied: false,
    expectedSequence: 1,
  });
  assert.deepEqual(registry.applyDelta(tabUpsert(1, navigated)), {
    applied: true,
    expectedSequence: 2,
  });
  assert.deepEqual(registry.get(clientInstanceId).tabs[0].target, target);
  assert.equal(registry.get(clientInstanceId).tabs[0].documentEpoch, 1);
});

test("a replaced tab gets a new incarnation that stale removal cannot close", () => {
  const { registry, full, tab, target } = inventoryFixture();
  registry.applyFull(full);
  const replacement = { ...target, tabIncarnation: "b1d79142-c8cc-480a-8c38-7e1485f05ab0" };
  assert.ok(
    registry.applyFull({ ...full, generation: 2, tabs: [{ ...tab, target: replacement }] }),
  );
  const removal = BrowserInventoryDeltaMessageSchema.parse({
    kind: "browser.inventory.delta",
    clientInstanceId,
    browserRunId,
    generation: 2,
    sequence: 1,
    delta: { kind: "tab.remove", target },
  });
  assert.deepEqual(registry.applyDelta(removal), { applied: true, expectedSequence: 2 });
  assert.deepEqual(registry.get(clientInstanceId).tabs[0].target, replacement);
});

test("a new browser run invalidates inventory deltas from the previous run", () => {
  const registry = new BrowserInventoryRegistry();
  const nextRun = "92fc23dd-37ba-48b3-9719-bb2ec0cdb9de";
  const current = BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId,
    browserRunId: nextRun,
    generation: 1,
    windows: [],
    tabs: [],
  });
  assert.ok(registry.applyFull(current));
  const stale = BrowserInventoryDeltaMessageSchema.parse({
    kind: "browser.inventory.delta",
    clientInstanceId,
    browserRunId,
    generation: 3,
    sequence: 1,
    delta: { kind: "window.remove", windowId: 4 },
  });
  assert.equal(registry.applyDelta(stale), undefined);
  assert.equal(registry.get(clientInstanceId).browserRunId, nextRun);
});

function inventoryFixture() {
  const registry = new BrowserInventoryRegistry();
  const target = {
    clientInstanceId,
    browserRunId,
    tabId: 19,
    tabIncarnation: "a1759117-6a6e-407e-b43d-e6100d9ffbd3",
  };
  const tab = {
    target,
    windowId: 4,
    index: 0,
    url: "https://example.test/one",
    title: "One",
    status: "complete",
    active: true,
    pinned: false,
    groupId: -1,
    documentEpoch: 0,
  };
  const full = BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId,
    browserRunId,
    generation: 1,
    windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
    tabs: [tab],
  });
  return { registry, full, tab, target };
}

function tabUpsert(sequence, tab) {
  return BrowserInventoryDeltaMessageSchema.parse({
    kind: "browser.inventory.delta",
    clientInstanceId,
    browserRunId,
    generation: 1,
    sequence,
    delta: { kind: "tab.upsert", tab },
  });
}

test("an in-place inventory resync on the bound socket does not rebind the executor", () => {
  const bound = {};
  const other = {};
  assert.equal(shouldConnect("apply", undefined, bound), true);
  assert.equal(shouldConnect("duplicate", undefined, bound), true);
  assert.equal(shouldConnect("apply", bound, bound), false);
  assert.equal(shouldConnect("apply", other, bound), true);
  assert.equal(shouldConnect("duplicate", other, bound), false);
});
