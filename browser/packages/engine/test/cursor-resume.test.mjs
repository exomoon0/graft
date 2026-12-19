import assert from "node:assert/strict";
import test from "node:test";

const paints = [];
globalThis.chrome = {
  runtime: { id: "test", getURL: (path) => "chrome-extension://test/" + path },
  storage: { local: { get: async () => ({}) } },
  tabs: { onRemoved: { addListener: () => undefined } },
  action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  scripting: {
    executeScript: async (options) => {
      if (options.args?.[0]) paints.push(options.args[0]);
      return [{ result: true }];
    },
  },
};

const cursor = await import("../dist/native-browser-cursor.js");
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a driven tab remembers only the last point", () => {
  cursor.showAgentCursor({ tabId: 11 }, 410.4, 220.6, true);
  assert.deepEqual(cursor.drivingCursor(11), { x: 410, y: 221 });
  assert.deepEqual(cursor.resumeUpdate(11), { resume: true, start: { x: 410, y: 221 } });
});

test("navigation restores the cursor only for a tab still driven by the agent", async () => {
  await settle();
  paints.length = 0;
  cursor.resumeAgentCursor(12);
  await settle();
  assert.equal(paints.length, 0);
  cursor.showAgentCursor({ tabId: 12 }, 300, 200);
  await settle();
  paints.length = 0;
  cursor.resumeAgentCursor(12);
  await settle();
  assert.deepEqual(paints, [{ resume: true, start: { x: 300, y: 200 } }]);
});
