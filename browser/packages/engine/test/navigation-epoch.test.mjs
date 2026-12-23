import assert from "node:assert/strict";
import test from "node:test";
import { NavigationEpoch } from "../dist/navigation-epoch.js";
import { settleEpoch } from "../dist/settle-epoch.js";

function settle(nav, probe) {
  return settleEpoch(
    nav,
    probe,
    () => ({ pending: 0, quiet: true, active: false, navigating: Boolean(nav.navigating) }),
    500,
    Date.now(),
    0,
    0,
  );
}
const ready = {
  ready: "complete",
  idle: 100,
  url: "https://example.com",
  document: "new",
  changes: 0,
};

test(
  "a commit during a probe discards the previous document and wakes on stop",
  { timeout: 1500 },
  async () => {
    const nav = new NavigationEpoch();
    let calls = 0;
    const result = await settle(nav, async () => {
      if (++calls > 1) return ready;
      nav.event("Page.frameRequestedNavigation", { frameId: "main" });
      nav.event("Page.frameStartedLoading", { frameId: "main" });
      nav.event("Page.frameNavigated", { frame: { id: "main" } });
      nav.event("Page.frameStoppedLoading", { frameId: "child" });
      assert.equal(nav.nav_epoch, 3);
      setImmediate(() => nav.event("Page.frameStoppedLoading", { frameId: "main" }));
      return { ...ready, document: "old" };
    });
    assert.equal(result.probe.document, "new");
    assert.equal(calls, 2);
  },
);

test(
  "dialogs defer probing, context loss and detach invalidate stale observations",
  { timeout: 1500 },
  async () => {
    const nav = new NavigationEpoch();
    nav.event("Page.javascriptDialogOpening", {});
    let calls = 0;
    const pending = settle(nav, async () => {
      calls++;
      if (calls === 1)
        nav.event("Runtime.executionContextDestroyed", { executionContextId: 5 }, undefined, 5);
      if (calls === 2) nav.event("Target.detachedFromTarget", {});
      return ready;
    });
    assert.equal(calls, 0);
    nav.event("Page.javascriptDialogClosed", {});
    assert.equal((await pending).why, "quiet");
    assert.equal(calls, 3);
    await nav.wait(nav.nav_epoch, 5);
  },
);
