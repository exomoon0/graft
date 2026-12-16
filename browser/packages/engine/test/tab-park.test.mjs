// Parking owned background tabs: discard the renderer while the tab stays, refuse anything that
// is active, pinned, audible, protected, busy or borrowed, and expose browser.parkTab.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PARK_IDLE_MINUTES_KEY,
  parkIdleMinutes,
  parkIneligibleReason,
  parkTabWith,
} from "../dist/native-browser-park.js";
import { browserParkApi } from "../dist/code-api-park.js";
import { browserTabIdHelper } from "../dist/code-api-helpers.js";
import { EFFECTS } from "../dist/kernel-effects.js";

const base = {
  id: 5,
  active: false,
  pinned: false,
  audible: false,
  discarded: false,
  autoDiscardable: true,
  status: "complete",
  url: "https://shop.test/",
};

test("eligibility skips every protected, active or non-owned state", () => {
  assert.equal(parkIneligibleReason({ ...base }, { owned: false }), "not_owned");
  assert.equal(parkIneligibleReason({ ...base, active: true }, { owned: true }), "active");
  assert.equal(parkIneligibleReason({ ...base, pinned: true }, { owned: true }), "pinned");
  assert.equal(parkIneligibleReason({ ...base, audible: true }, { owned: true }), "audible");
  assert.equal(
    parkIneligibleReason({ ...base, autoDiscardable: false }, { owned: true }),
    "protected",
  );
  assert.equal(parkIneligibleReason({ ...base, status: "loading" }, { owned: true }), "loading");
  assert.equal(parkIneligibleReason({ ...base }, { owned: true, guarded: true }), "busy");
  assert.equal(
    parkIneligibleReason({ ...base }, { owned: true, idleMs: 1000, touchedAt: 100, now: 500 }),
    "busy",
  );
  assert.equal(
    parkIneligibleReason({ ...base }, { owned: true, idleMs: 1000, touchedAt: 100, now: 1200 }),
    undefined,
  );
});

function stubTabs(state, options = {}) {
  const order = [];
  const api = {
    get: async (id) => state.get(id),
    discard: async (id) => {
      order.push(["discard", id]);
      if (options.throwOnDiscard) throw new Error("discard refused");
      const tab = state.get(id);
      if (!tab) return undefined;
      const next = { ...tab, discarded: true };
      if (!options.leaveDiscardedFalse) state.set(id, next);
      return options.returnUndiscarded ? { ...tab, discarded: false } : next;
    },
  };
  return { api, order };
}

test("an eligible tab detaches first, then discards, and stays open", async () => {
  const state = new Map([[5, { ...base }]]);
  const { api, order } = stubTabs(state);
  const result = await parkTabWith(api, 5, {
    owned: true,
    detach: async (id) => {
      order.push(["detach", id]);
    },
  });
  assert.equal(result.parked, true);
  assert.equal(result.discarded, true);
  assert.deepEqual(order, [
    ["detach", 5],
    ["discard", 5],
  ]);
  assert.equal(state.get(5).discarded, true, "the tab and its URL stay");
});

test("a borrowed or protected tab is refused and never discarded", async () => {
  const state = new Map([[5, { ...base, pinned: true }]]);
  const { api, order } = stubTabs(state);
  const pinned = await parkTabWith(api, 5, { owned: true });
  assert.equal(pinned.parked, false);
  assert.equal(pinned.reason, "pinned");
  const borrowedState = new Map([[6, { ...base, id: 6 }]]);
  const borrowed = stubTabs(borrowedState);
  const refused = await parkTabWith(borrowed.api, 6, { owned: false });
  assert.equal(refused.parked, false);
  assert.equal(refused.reason, "not_owned");
  assert.deepEqual(order, []);
  assert.deepEqual(borrowed.order, []);
});

test("an already parked tab answers parked without discarding again", async () => {
  const state = new Map([[5, { ...base, discarded: true }]]);
  const { api, order } = stubTabs(state);
  let detached = 0;
  const result = await parkTabWith(api, 5, {
    owned: true,
    detach: async () => {
      detached += 1;
    },
  });
  assert.equal(result.parked, true);
  assert.equal(result.already, true);
  assert.equal(detached, 0);
  assert.deepEqual(order, []);
});

test("a failed discard and a missing tab are reported, not thrown", async () => {
  const state = new Map([[5, { ...base }]]);
  const failed = await parkTabWith(stubTabs(state, { throwOnDiscard: true }).api, 5, {
    owned: true,
  });
  assert.equal(failed.parked, false);
  assert.equal(failed.reason, "failed");
  assert.match(failed.error, /discard refused/);
  const undiscarded = await parkTabWith(stubTabs(state, { returnUndiscarded: true }).api, 5, {
    owned: true,
  });
  assert.equal(undiscarded.parked, false);
  assert.equal(undiscarded.reason, "failed");
  const missing = await parkTabWith(stubTabs(state).api, 99, { owned: true });
  assert.equal(missing.parked, false);
  assert.equal(missing.reason, "missing");
});

test("browser.parkTab accepts a tab id, a tab or page, or the working tab", async () => {
  const calls = [];
  const __call = async (value) => {
    calls.push(value);
    return { parked: true };
  };
  const __tabId = new Function(`${browserTabIdHelper}; return __tabId;`)();
  const browser = new Function(
    "browser",
    "__call",
    "__tabId",
    "__lastTarget",
    `${browserParkApi}\nreturn browser;`,
  )({}, __call, __tabId, { tabId: 9 });
  assert.equal(typeof browser.parkTab, "function");
  await browser.parkTab(7);
  await browser.parkTab({ target: { tabId: 8 } });
  await browser.parkTab();
  assert.deepEqual(
    calls.map((call) => [call.tabs, call.tabId]),
    [
      ["park", 7],
      ["park", 8],
      ["park", 9],
    ],
  );
  assert.throws(() => browser.parkTab("not-a-tab"), /INVALID_TARGET/);
});

test("the kernel declares the park effect and the parkIdle setting key is exported", async () => {
  assert.ok(EFFECTS.some((effect) => effect.name === "tab.park"));
  assert.equal(PARK_IDLE_MINUTES_KEY, "browserkit-park-idle-minutes");
  globalThis.chrome = {
    storage: { local: { get: async () => ({ [PARK_IDLE_MINUTES_KEY]: 10 }) } },
  };
  assert.equal(await parkIdleMinutes(), 10);
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  assert.equal(await parkIdleMinutes(), 0);
});
