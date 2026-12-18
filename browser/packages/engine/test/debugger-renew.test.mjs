import assert from "node:assert/strict";
import test from "node:test";

const {
  renewAttach,
  debuggerBlocked,
  blockedByExtension,
  attachBlockKind,
  attachBlockedByFrame,
  attachBlockHint,
  BLOCKED_NOTE,
} = await import("../dist/native-browser-attach-block.js");

test("renew blocked by another extension's popup keeps the tab and retries next step", async () => {
  // A fake extension: the agent's set, and a debugger that fails once then attaches.
  const agentTabs = new Set([42]);
  let calls = 0;
  const attach = async () => {
    calls += 1;
    if (calls === 1)
      throw new Error("Cannot access a chrome-extension:// URL of different extension");
  };
  await assert.rejects(renewAttach(42, attach), (error) => {
    assert.equal(error.message, "DEBUGGER_DETACHED");
    assert.match(error.detail, /blocked by another extension/);
    return true;
  });
  assert.ok(agentTabs.has(42), "the tab id survives");
  assert.equal(debuggerBlocked(42), BLOCKED_NOTE);
  await renewAttach(42, attach);
  assert.equal(calls, 2);
  assert.equal(debuggerBlocked(42), undefined);
});

test("a password-manager frame is told apart from another debugger, with its own hint", async () => {
  const frame = new Error("Cannot access a chrome-extension:// URL of different extension");
  assert.equal(attachBlockKind(frame), "extension-frame");
  assert.equal(
    attachBlockKind(new Error("Another debugger is already attached: " + frame.message)),
    "extension-frame",
    "the frame cause wins even under the other-debugger label",
  );
  assert.equal(attachBlockKind(new Error("Another debugger is already attached")), "debugger");
  assert.equal(attachBlockKind(new Error("No tab with given id 1")), undefined);
  assert.match(attachBlockHint("extension-frame"), /another extension put a chrome-extension/);
  assert.match(attachBlockHint("extension-frame"), /passwordManagerAutofill=true/);
  assert.match(attachBlockHint("debugger"), /DevTools/);
  await assert.rejects(
    renewAttach(9, async () => {
      throw frame;
    }),
    (error) => {
      assert.equal(error.message, "DEBUGGER_DETACHED");
      assert.match(error.detail, /another extension put a chrome-extension:\/\/ frame on this tab/);
      assert.match(error.detail, /passwordManagerAutofill=true/);
      assert.doesNotMatch(error.detail, /another debugger \(for example DevTools\) is already/);
      return true;
    },
  );
  await assert.rejects(
    renewAttach(10, async () => {
      throw new Error("Another debugger is already attached");
    }),
    (error) => {
      assert.match(error.detail, /another debugger \(for example DevTools\) is already attached/);
      return true;
    },
  );
});

test("a blocked attach is recognised through a coded error's detail, not just its message", () => {
  const coded = new Error("DEBUGGER_DETACHED");
  coded.detail =
    "Tab 9 is blocked by another extension (a password manager menu put a chrome-extension:// frame on this tab)";
  assert.equal(attachBlockedByFrame(coded), true);
  assert.equal(attachBlockedByFrame(new Error("DEBUGGER_DETACHED")), false);
  assert.equal(
    attachBlockedByFrame(
      new Error("Cannot access a chrome-extension:// URL of different extension"),
    ),
    true,
  );
  assert.equal(attachBlockedByFrame(new Error("another debugger (for example DevTools)")), false);
});

test("with password-manager autofill already on, the hint says so and never asks to turn it on", async () => {
  const on = attachBlockHint("extension-frame", true);
  assert.match(on, /passwordManagerAutofill is already on/);
  assert.match(on, /loopback debugger/);
  assert.doesNotMatch(on, /turn on passwordManagerAutofill/);
  const off = attachBlockHint("extension-frame", false);
  assert.match(
    off,
    /turn on passwordManagerAutofill \(graft settings set passwordManagerAutofill=true\)/,
  );
  assert.match(attachBlockHint("debugger", true), /DevTools/);
});

test("an inspected outcome names only what the inspection actually showed", () => {
  const confirmed = attachBlockHint("extension-frame", true, "popup_confirmed");
  assert.match(confirmed, /a visible extension popup was confirmed on this sign-in page/);
  assert.doesNotMatch(confirmed, /another extension put a chrome-extension/);
  const suspected = attachBlockHint("extension-frame", true, "extension_frame_suspected");
  assert.match(suspected, /no visible popup menu was confirmed/);
  assert.doesNotMatch(suspected, /visible extension popup was confirmed/);
});

test("renewAttach reads the current autofill setting for its hint", async () => {
  const frame = async () => {
    throw new Error("Cannot access a chrome-extension:// URL of different extension");
  };
  await assert.rejects(
    renewAttach(71, frame, async () => true),
    (error) => {
      assert.equal(error.message, "DEBUGGER_DETACHED");
      assert.match(error.detail, /already on/);
      assert.doesNotMatch(error.detail, /turn on passwordManagerAutofill/);
      return true;
    },
  );
  await assert.rejects(
    renewAttach(72, frame, async () => false),
    (error) => {
      assert.match(error.detail, /turn on passwordManagerAutofill/);
      return true;
    },
  );
});

test("another debugger already attached is a block; other failures are not", async () => {
  assert.equal(blockedByExtension(new Error("Another debugger is already attached")), true);
  await assert.rejects(
    renewAttach(1, async () => {
      throw new Error("No tab with given id 1");
    }),
    /No tab with given id/,
  );
  assert.equal(debuggerBlocked(1), undefined);
});
