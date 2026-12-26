// BrowserInventoryRegistry.evict: only the exact target (same tab incarnation) is dropped.
// Evicting a dead incarnation must never remove the live tab that replaced it under the same
// tab id — that is how a just-opened tab started answering TARGET_LOST.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";

const clientInstanceId = "091b9308-1ee9-420e-b71f-a564a5a27701";
const browserRunId = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const otherRunId = "4ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const incarnation1 = "a1759117-6a6e-407e-b43d-e6100d9ffbd3";
const incarnation2 = "b1759117-6a6e-407e-b43d-e6100d9ffbd3";

function target(tabIncarnation, runId = browserRunId) {
  return { clientInstanceId, browserRunId: runId, tabId: 19, tabIncarnation };
}

function registryWith(tabIncarnation) {
  const registry = new BrowserInventoryRegistry();
  const applied = registry.applyFull(
    BrowserInventoryFullSchema.parse({
      kind: "browser.inventory.full",
      clientInstanceId,
      browserRunId,
      generation: 1,
      windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
      tabs: [
        {
          target: target(tabIncarnation),
          windowId: 4,
          index: 0,
          url: "https://example.test/synthetic",
          title: "Synthetic page",
          status: "complete",
          active: true,
          pinned: false,
          groupId: -1,
          documentEpoch: 4,
        },
      ],
    }),
  );
  assert.ok(applied && applied !== "duplicate");
  return registry;
}

test("evict drops the exact target it is given", () => {
  const registry = registryWith(incarnation1);
  assert.equal(registry.evict(target(incarnation1)), true);
  assert.equal(registry.findTarget(target(incarnation1)), undefined);
  assert.deepEqual(registry.get(clientInstanceId)?.tabs, []);
});

test("evicting a replaced incarnation leaves the live tab in place", () => {
  const registry = registryWith(incarnation2);
  assert.equal(registry.evict(target(incarnation1)), false);
  assert.equal(registry.findTarget(target(incarnation2))?.target.tabIncarnation, incarnation2);
});

test("evicting under another browser run leaves the tab in place", () => {
  const registry = registryWith(incarnation1);
  assert.equal(registry.evict(target(incarnation1, otherRunId)), false);
  assert.ok(registry.findTarget(target(incarnation1)));
});

test("drop clears a disconnected client's cached tabs so stale targets are not routed", () => {
  const registry = registryWith(incarnation1);
  assert.equal(registry.drop(clientInstanceId), true);
  assert.equal(registry.get(clientInstanceId), undefined);
  assert.equal(registry.findTarget(target(incarnation1)), undefined);
  assert.equal(registry.drop(clientInstanceId), false);
});
