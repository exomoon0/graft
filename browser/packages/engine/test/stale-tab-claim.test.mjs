// An orphaned tab claim (its session died between calls: no cell in flight, tab untouched
// past the stale window) is reclaimable by another session; a live claim never is. Pure node
// with a fake chrome global: no browser is launched.
import assert from "node:assert/strict";
import test from "node:test";

const storageSet = [];
globalThis.chrome = {
  runtime: { id: "test" },
  storage: {
    local: { get: async () => ({}), set: async (value) => storageSet.push(value) },
    session: { get: async () => ({}), set: async () => undefined },
  },
  action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
};

const cleanup = await import("../dist/native-browser-tab-cleanup.js");
const session = await import("../dist/native-browser-session.js");

const OWNER = "owner-chat";
const OTHER = "other-chat";

/** Tracks a tab as OWNER touched it `ageMs` ago (Date.now is the only clock it reads). */
function trackAged(tabId, ageMs) {
  const realNow = Date.now;
  Date.now = () => realNow() - ageMs;
  try {
    cleanup.trackAgentTab(tabId, OWNER, { url: "https://discord.test/" });
  } finally {
    Date.now = realNow;
  }
  session.bindBrowserSession(tabId, OWNER);
}

test("a fresh foreign tab is not reclaimable while its owner could still be live", () => {
  trackAged(41, 0);
  assert.equal(cleanup.foreignTabReclaimable(41, OWNER), false);
  assert.equal(cleanup.reclaimForeignTab(41, OWNER), false);
  assert.equal(session.browserSessionOwner(41), OWNER, "the claim is untouched");
});

test("a tab whose owner has a cell in flight is never reclaimable, however old", () => {
  trackAged(42, cleanup.OWNER_STALE_MS + 60_000);
  session.browserRun(OWNER, true);
  try {
    assert.equal(cleanup.foreignTabReclaimable(42, OWNER), false);
    assert.equal(cleanup.reclaimForeignTab(42, OWNER), false);
  } finally {
    session.browserRun(OWNER, false);
  }
  assert.equal(session.browserSessionOwner(42), OWNER);
});

test("an orphaned claim (no run, untouched past the window) is released for reclaim", async () => {
  trackAged(43, cleanup.OWNER_STALE_MS + 60_000);
  assert.equal(cleanup.foreignTabReclaimable(43, OWNER), true);
  assert.equal(cleanup.reclaimForeignTab(43, OWNER), true);
  assert.equal(session.browserSessionOwner(43), undefined, "ownership is gone");
  assert.equal(
    cleanup.reclaimForeignTab(43, OWNER),
    false,
    "nothing left to reclaim a second time",
  );
  // The other session can now bind the tab as its own.
  session.bindBrowserSession(43, OTHER);
  assert.equal(session.browserSessionOwner(43), OTHER);
});

test("an unknown tab is never reclaimable", () => {
  assert.equal(cleanup.foreignTabReclaimable(404, OWNER), false);
  assert.equal(cleanup.reclaimForeignTab(404, OWNER), false);
});
