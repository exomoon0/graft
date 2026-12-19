import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTOFILL_BLOCKED_REASON,
  AUTOFILL_KEY,
  AUTOFILL_SUPPRESSED_ATTR,
  CHROME_AUTOFILL_SUPPRESSION_SCRIPT,
  autofillPickPlan,
  identityMatchesAccount,
  isPasswordManagerFrame,
  matchAutofillChoice,
  mayClickAutofill,
  maySuppressChromeAutofill,
  passwordManagerOf,
  pickAutofillMenu,
} from "../dist/native-browser-autofill.js";
import {
  SWEEP_SCAN,
  chooseSweepControl,
  controlIntent,
  obstructionKind,
  sweepDecision,
  sweepClickExpression,
} from "../dist/native-browser-sweeper.js";
import { maySweepTab, sweepPlan, sweeperOn } from "../dist/native-browser-sweeper-runtime.js";

import { handoffActive } from "../dist/native-browser-control.js";

const field = { left: 100, top: 200, width: 300, height: 40 };
const menu = (url, overrides = {}) => ({
  url,
  left: 100,
  top: 250,
  width: 300,
  height: 120,
  ...overrides,
});

test("password-manager frames are recognised by provider", () => {
  assert.equal(
    isPasswordManagerFrame("chrome-extension://abc/"),
    false,
    "an unknown extension is not a known manager",
  );
  assert.equal(passwordManagerOf("https://1password.com/autofill?frame=1"), "1password");
  assert.equal(passwordManagerOf("https://cdn.protonpass.me/menu"), "proton-pass");
  assert.equal(passwordManagerOf("https://example.com/"), undefined);
});

test("only a visible menu anchored to the field is picked, and the nearest wins", () => {
  assert.equal(pickAutofillMenu([menu("https://bitwarden.com/x")], field)?.provider, "bitwarden");
  // Too far below the field.
  assert.equal(pickAutofillMenu([menu("https://bitwarden.com/x", { top: 900 })], field), undefined);
  // Beside the field, not under it.
  assert.equal(
    pickAutofillMenu([menu("https://bitwarden.com/x", { left: 900 })], field),
    undefined,
  );
  // Hidden.
  assert.equal(
    pickAutofillMenu([menu("https://bitwarden.com/x", { width: 10, height: 10 })], field),
    undefined,
  );
  const near = pickAutofillMenu(
    [menu("https://1password.com/x", { top: 400 }), menu("https://bitwarden.com/x", { top: 260 })],
    field,
  );
  assert.equal(near?.provider, "bitwarden");
  assert.equal(near?.y, 260 + 60);
});

test("Chrome's own dropdown is suppressed in the page only when the user opted in", () => {
  assert.equal(maySuppressChromeAutofill({ allowed: false }), false);
  assert.equal(maySuppressChromeAutofill({ allowed: true }), true);
  // Pure-browser: the script rewrites login fields to one-time-code and keeps the original
  // value under the marker attribute; no OS-level keystrokes anywhere.
  assert.match(CHROME_AUTOFILL_SUPPRESSION_SCRIPT, /one-time-code/);
  assert.match(CHROME_AUTOFILL_SUPPRESSION_SCRIPT, new RegExp(AUTOFILL_SUPPRESSED_ATTR));
  assert.match(CHROME_AUTOFILL_SUPPRESSION_SCRIPT, /type === "password"/);
  assert.equal(AUTOFILL_SUPPRESSED_ATTR, "data-signin-autofill");
});

test("the answer is clicked only when the user opted in", () => {
  const anchored = pickAutofillMenu([menu("https://bitwarden.com/x", { top: 250 })], field);
  assert.equal(mayClickAutofill({ allowed: false }, anchored), false);
  assert.equal(mayClickAutofill({ allowed: true }, anchored), true);
  assert.equal(mayClickAutofill({ allowed: true }, undefined), false);
  assert.equal(AUTOFILL_KEY, "graft-allow-password-manager-autofill");
});

test("the pick plan: overlay first when attach works, truthful blocked when it does not", () => {
  const anchored = pickAutofillMenu([menu("https://bitwarden.com/x", { top: 250 })], field);
  assert.equal(autofillPickPlan({ allowed: true }, anchored, false), "overlay");
  // Setting off: no pick on either path, whatever the attach state.
  assert.equal(autofillPickPlan({ allowed: false }, anchored, false), undefined);
  assert.equal(autofillPickPlan({ allowed: false }, anchored, true), undefined);
  // Attach blocked by another extension's frame: the overlay path needs the same attach. A
  // managed profile's loopback debugger can still deliver the click; without one the plan is
  // the truthful blocked fallback, never an overlay attempt that cannot run.
  assert.equal(autofillPickPlan({ allowed: true }, anchored, true), "blocked");
  assert.equal(autofillPickPlan({ allowed: true }, anchored, true, true), "loopback");
  assert.equal(autofillPickPlan({ allowed: true }, undefined, true), "blocked");
  assert.equal(autofillPickPlan({ allowed: true }, undefined, true, true), "blocked");
  assert.equal(AUTOFILL_BLOCKED_REASON, "EXTENSION_FRAME_BLOCKS_ATTACH");
  // No anchored menu and attach fine: nothing to pick.
  assert.equal(autofillPickPlan({ allowed: true }, undefined, false), undefined);
});

test("a button's label says what clicking it would do; purchases are never a target", () => {
  assert.equal(controlIntent("Reject all"), "reject");
  assert.equal(controlIntent("Only necessary"), "reject");
  assert.equal(controlIntent("Close"), "close");
  assert.equal(controlIntent("Got it"), "close");
  assert.equal(controlIntent("Accept all"), "accept");
  assert.equal(controlIntent("Buy now"), "other");
  assert.equal(controlIntent("Delete account"), "other");
  assert.equal(controlIntent(""), "other");
});

test("the overlay's wording picks its kind", () => {
  assert.equal(obstructionKind("We use cookies for analytics"), "cookie");
  assert.equal(obstructionKind("Get 20% off your first order"), "modal");
  assert.equal(obstructionKind("Take a tour of the new dashboard"), "onboarding");
  assert.equal(obstructionKind("Your order has shipped"), undefined);
});

test("a reject beats a close, and an accept-only notice is left alone", () => {
  const choice = chooseSweepControl([
    { label: "Accept all", x: 1, y: 2 },
    { label: "Close", x: 3, y: 4 },
    { label: "Reject all", x: 5, y: 6 },
  ]);
  assert.equal(choice?.intent, "reject");
  assert.equal(choice?.control.x, 5);
  assert.equal(chooseSweepControl([{ label: "Accept all", x: 1, y: 2 }]), undefined);
  assert.equal(chooseSweepControl([{ label: "Buy now", x: 1, y: 2 }]), undefined);
});

test("a sweep happens only when on, covering, and closable", () => {
  const controls = [{ label: "Reject all", x: 5, y: 6 }];
  assert.equal(
    sweepDecision({ enabled: false, kind: "cookie", covering: true, controls, text: "cookies" })
      .sweep,
    false,
  );
  assert.equal(
    sweepDecision({ enabled: true, kind: "cookie", covering: false, controls, text: "cookies" })
      .sweep,
    false,
  );
  assert.equal(
    sweepDecision({ enabled: true, covering: true, controls, text: "cookies" }).sweep,
    false,
  );
  assert.equal(
    sweepDecision({
      enabled: true,
      kind: "onboarding",
      covering: true,
      controls,
      text: "Take a tour",
    }).sweep,
    true,
  );
  assert.equal(
    sweepDecision({
      enabled: true,
      kind: "cookie",
      covering: true,
      controls: [{ label: "Accept", x: 1, y: 2 }],
      text: "cookies",
    }).sweep,
    false,
  );
});

test("a full-width bar counts as covering, deterministically", () => {
  assert.match(SWEEP_SCAN, /viewport\.w \* 0\.8/);
});

test("a dismissed or already-tried control is not re-planned", () => {
  const scan = {
    kindText: "Take a tour",
    covering: true,
    controls: [{ label: "Close", x: 3, y: 4 }],
  };
  assert.equal(sweepPlan(scan, { enabled: true }).label, "Close");
  assert.equal(sweepPlan(scan, { enabled: true, tried: ["Close"] }).swept, false);
});

test("the runtime requires explicit opt-in and refuses an active handoff lease", async (t) => {
  let saved;
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: { get: async (key) => ({ [key]: saved }) } } };
  t.after(() => {
    globalThis.chrome = previous;
    handoffActive(31, false);
  });
  for (const value of [undefined, false, "true"]) {
    saved = value;
    assert.equal(await sweeperOn(), false);
  }
  saved = true;
  assert.equal(await sweeperOn(), true);
  assert.equal(maySweepTab(31), true);
  handoffActive(31, true);
  assert.equal(maySweepTab(31), false);
});

test("commit cannot dismiss auth, consent, payment, protected-frame or handoff surfaces", () => {
  const point = { label: "Close", x: 50, y: 50 };
  let clicks = 0;
  const box = { left: 0, top: 0, width: 100, height: 100 };
  const button = {
    innerText: "Close",
    closest: () => null,
    getBoundingClientRect: () => box,
    contains: (hit) => hit === button,
    click: () => {
      clicks++;
    },
  };
  let words = "Take a tour";
  let hasFrame = false;
  let hasCard = false;
  let hasProtectedField = false;
  let hit = button;
  const node = {
    id: "tour",
    get innerText() {
      return words;
    },
    getAttribute: () => null,
    getBoundingClientRect: () => box,
    querySelector: () => (hasProtectedField ? {} : null),
    querySelectorAll: () => [button],
  };
  const document = {
    querySelector: () => (hasCard ? {} : null),
    querySelectorAll: (selector) =>
      selector.startsWith("iframe") ? (hasFrame ? [node] : []) : [node],
    elementFromPoint: () => hit,
  };
  const run = () =>
    new Function(
      "document",
      "innerWidth",
      "innerHeight",
      "getComputedStyle",
      "return " + sweepClickExpression(point),
    )(document, 100, 100, () => ({ position: "fixed" }));
  for (const text of [
    "Take a tour: sign in",
    "Promo and tracking consent",
    "Payment discount",
    "Handoff tutorial",
  ]) {
    words = text;
    assert.equal(run(), null, text);
  }
  words = "Take a tour";
  hasFrame = true;
  assert.equal(run(), null, "protected iframe");
  hasFrame = false;
  hasCard = true;
  assert.equal(run(), null, "Graft handoff card");
  hasCard = false;
  hasProtectedField = true;
  assert.equal(run(), null, "form fields with no identifying text");
  hasProtectedField = false;
  hit = node;
  assert.equal(run(), null, "unrelated surface covering the button");
  assert.equal(clicks, 0);
  hit = button;
  assert.equal(run(), true, "a regular tutorial may be dismissed");
  assert.equal(clicks, 1);
});

test("multi-account suggestions are matched explicitly, never by first index", () => {
  const choices = ["Work account", "Personal account", "ada@example.com"];
  assert.equal(matchAutofillChoice(["Only account"]), 0, "a single suggestion needs no account");
  assert.equal(
    matchAutofillChoice(choices),
    undefined,
    "several accounts never pick the first blindly",
  );
  assert.equal(matchAutofillChoice(choices, "personal account"), 1, "exact match ignores case");
  assert.equal(matchAutofillChoice(choices, "ada@example.com"), 2);
  assert.equal(
    matchAutofillChoice(choices, "account"),
    undefined,
    "an ambiguous partial match asks",
  );
  assert.equal(matchAutofillChoice(choices, "work"), 0, "a unique partial match is safe");
  assert.equal(matchAutofillChoice(choices, "missing"), undefined);
});

test("the filled username must match the requested account before submitting", () => {
  assert.equal(identityMatchesAccount(undefined, "ada@example.com"), true);
  assert.equal(identityMatchesAccount("ada@example.com", "ada@example.com"), true);
  assert.equal(identityMatchesAccount("ada@example.com", "ADA@example.com"), true);
  assert.equal(identityMatchesAccount("ada@example.com", "work@example.com"), false);
});
