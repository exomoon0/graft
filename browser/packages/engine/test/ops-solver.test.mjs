// Ops-solver primitives, engine side: deterministic password fallback ladder, stuck-loop
// detector + wall-clock cap, free-scope selection (pure classifier and the page-side script
// run against a linkedom fixture), the DOM capture probe, portal snapshot/restore, and the
// sandbox API surface. Pure node: no browser, no Chrome — page scripts run in vm/linkedom.
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  meetsPasswordPolicy,
  passwordLadder,
  regeneratePassword,
} from "../dist/native-browser-password-policy.js";
import {
  LoopGuard,
  WallClockCap,
  createWallClockCap,
  signatureOf,
} from "../dist/native-browser-loop-guard.js";
import { classifyScope, SCOPE_SELECT_SCRIPT } from "../dist/native-browser-scope-selection.js";
import { captureProbeScript } from "../dist/native-browser-capture-secret.js";
import { HostIncidentLog } from "../dist/portal-cooldown.js";
import { browserOpsSolverApi } from "../dist/code-api-ops-solver.js";
import { browserPlaywrightApi } from "../dist/code-api-playwright.js";

/* -------------------------------------------------------- password ladder */

test("regeneratePassword is deterministic and sheds classes down the ladder", () => {
  const policy = {};
  const level0 = regeneratePassword(policy, "seed-1", 0);
  assert.equal(regeneratePassword(policy, "seed-1", 0), level0, "same inputs, same password");
  assert.notEqual(regeneratePassword(policy, "seed-2", 0), level0);
  assert.equal(level0.length, 20);
  assert.match(level0, /[a-z]/);
  assert.match(level0, /[A-Z]/);
  assert.match(level0, /\d/);
  assert.match(level0, /[^A-Za-z0-9]/);

  const level1 = regeneratePassword(policy, "seed-1", 1);
  assert.equal(level1.length, 16);
  assert.doesNotMatch(level1, /[^A-Za-z0-9]/, "level 1 drops symbols");
  assert.match(level1, /[A-Z]/);

  const level2 = regeneratePassword(policy, "seed-1", 2);
  assert.ok(level2.length < level1.length, "later levels shorten");
  assert.doesNotMatch(level2, /[A-Z]/, "level 2 keeps lower+digits only");
  assert.match(level2, /\d/);

  // Past the end clamps to the simplest rung, which still meets the default policy.
  assert.equal(regeneratePassword(policy, "seed-1", 99), level2);
  for (const pw of [level0, level1, level2])
    assert.equal(meetsPasswordPolicy(pw, policy), true, `${pw} meets the default policy`);

  const ladder = passwordLadder(policy);
  assert.equal(ladder.length, 3);
  assert.deepEqual(ladder[2].classes, ["lower", "digits"]);
});

test("explicit policy requirements are hard constraints the ladder never relaxes", () => {
  const policy = { minLength: 14, maxLength: 18, require: { symbols: true }, excludeChars: "!" };
  for (let level = 0; level < 6; level++) {
    const pw = regeneratePassword(policy, "seed-x", level);
    assert.ok(pw.length >= 14 && pw.length <= 18, `level ${level} within bounds`);
    assert.match(pw, /[^A-Za-z0-9]/, `level ${level} keeps the required symbol`);
    assert.equal(pw.includes("!"), false);
    assert.equal(meetsPasswordPolicy(pw, policy), true);
  }
  assert.throws(
    () => regeneratePassword({ require: { symbols: true }, excludeChars: "!@#$%^&*-_=+?" }, "s"),
    /INVALID_INPUT/,
  );
  // A length the policy asks for is honoured at level 0.
  assert.equal(regeneratePassword({ length: 12 }, "seed-1", 0).length, 12);
});

/* ------------------------------------------------------------- loop guard */

test("the loop guard nudges once, then reports stuck once, and resets on change", () => {
  const guard = new LoopGuard();
  assert.equal(guard.observe("a").verdict, "ok");
  assert.equal(guard.observe("a").verdict, "ok");
  assert.equal(guard.observe("a").verdict, "nudged");
  assert.equal(guard.observe("a").verdict, "ok", "the nudge fires once per run");
  assert.equal(guard.observe("a").verdict, "stuck");
  assert.equal(guard.observe("a").verdict, "ok", "stuck fires once until the state changes");
  const changed = guard.observe("b");
  assert.equal(changed.verdict, "ok");
  assert.equal(changed.repeats, 1, "a changed signature restarts the run");
  guard.reset();
  assert.equal(guard.observe("b").repeats, 1);
});

test("signatureOf is key-order stable and value sensitive", () => {
  assert.equal(signatureOf({ b: 1, a: { d: 4, c: 3 } }), signatureOf({ a: { c: 3, d: 4 }, b: 1 }));
  assert.notEqual(signatureOf({ a: 1 }), signatureOf({ a: 2 }));
});

test("the wall-clock cap expires and resets", () => {
  let now = 0;
  const cap = new WallClockCap(1_000, 0, () => now);
  assert.deepEqual(cap.check(), { expired: false, elapsedMs: 0, remainingMs: 1_000 });
  now = 1_500;
  assert.equal(cap.check().expired, true);
  cap.reset();
  assert.equal(cap.check().expired, false);
  const created = createWallClockCap(10, () => 0);
  assert.ok(created.check().remainingMs >= 60_000, "the floor is a minute");
});

/* --------------------------------------------------------- scope selection */

test("classifyScope separates free scopes from paid, disabled and locked ones", () => {
  assert.equal(classifyScope({ label: "read:profile" }), "free");
  assert.equal(classifyScope({ label: "write", checked: true }), "free");
  assert.equal(classifyScope({ label: "Pro analytics" }), "paid");
  assert.equal(classifyScope({ label: "Premium export", priceText: "$12/mo" }), "paid");
  assert.equal(classifyScope({ label: "Team workspace", priceText: "€9 per month" }), "paid");
  assert.equal(classifyScope({ label: "read", disabled: true }), "disabled");
  assert.equal(classifyScope({ label: "read", ariaDisabled: true }), "disabled");
  assert.equal(classifyScope({ label: "read", locked: true }), "disabled");
  assert.equal(classifyScope({ label: "🔒 admin" }), "disabled");
  assert.equal(
    classifyScope({ label: "Profile settings" }),
    "free",
    "Pro inside a word is not paid",
  );
});

const SCOPE_FIXTURE = `
  <label><input type="checkbox" id="free1"> read:profile</label>
  <label><input type="checkbox" id="free2" checked> read:email</label>
  <label><input type="checkbox" id="paid1"> Pro analytics $12/mo</label>
  <label><input type="checkbox" id="paid2"> Premium export</label>
  <label><input type="checkbox" id="off1" disabled> write:disabled</label>
  <label><input type="checkbox" id="off2" aria-disabled="true"> write:aria</label>
  <label><input type="checkbox" id="lock1"> 🔒 admin:locked</label>
  <fieldset disabled><label><input type="checkbox" id="off3"> in disabled fieldset</label></fieldset>`;

test("the page-side scope script ticks only the free unchecked boxes", () => {
  const { document } = parseHTML(`<!doctype html><html><body>${SCOPE_FIXTURE}</body></html>`);
  // linkedom has no checkbox activation behaviour: stub click to record and toggle, and
  // reflect the checked attribute the way a real DOM would expose it as the property.
  const clicked = [];
  for (const el of document.querySelectorAll('input[type="checkbox"]')) {
    if (el.hasAttribute("checked")) el.checked = true;
    el.click = () => {
      clicked.push(el.id);
      el.checked = !el.checked;
    };
  }
  const result = runScope(document);
  const checked = (id) => document.getElementById(id).checked === true;
  assert.equal(checked("free1"), true, "free unchecked gets ticked");
  assert.equal(checked("free2"), true, "already-checked free stays");
  assert.equal(checked("paid1"), false);
  assert.equal(checked("paid2"), false);
  assert.equal(checked("off1"), false);
  assert.equal(checked("off2"), false);
  assert.equal(checked("lock1"), false);
  assert.equal(checked("off3"), false);
  assert.deepEqual(clicked, ["free1"], "only the free unchecked box is clicked");
  assert.ok(result.selected.some((label) => label.includes("read:profile")));
  assert.equal(result.selected.length, 1, "only the newly ticked free scope is reported");
  assert.ok(result.skippedPaid.some((label) => label.includes("Pro analytics")));
  assert.ok(result.skippedDisabled.length >= 3);
  assert.equal(result.selected.join(" ").includes("Premium"), false);
});

function runScope(document) {
  // The script is an IIFE returning the result; capture it through a wrapper return.
  const wrapped = new Function("document", `return (${SCOPE_SELECT_SCRIPT});`);
  return wrapped(document);
}

/* ------------------------------------------------------------ capture probe */

function loadDoc(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("*"))
    el.getBoundingClientRect = () => ({ width: 10, height: 10 });
  const style = () => ({ display: "block", visibility: "visible" });
  return { document, style, location: { href: "https://app.example.com/keys" } };
}

function probe(html, selector) {
  const { document, style, location } = loadDoc(html);
  const run = new Function(
    "document",
    "getComputedStyle",
    "location",
    `return (${captureProbeScript(selector)});`,
  );
  return run(document, style, location);
}

test("the capture probe reads a named field and refuses passwords and ambiguity", () => {
  const minted = probe(`<input id="k" name="key" value="sk-minted-1">`, "#k");
  assert.equal(minted.value, "sk-minted-1");
  assert.equal(minted.url, "https://app.example.com/keys");

  const byHeuristic = probe(`<input name="api_key" value="sk-heuristic">`);
  assert.equal(byHeuristic.value, "sk-heuristic");

  const password = probe(`<input id="pw" type="password" value="hunter2x">`, "#pw");
  assert.equal(password.value, "", "a password field is never read by capture");
  assert.equal(password.reason, "NO_SECRET_FIELD");

  const ambiguous = probe(
    `<input name="api_key" value="one-value"><input name="token" value="two-value">`,
  );
  assert.equal(ambiguous.value, "");
  assert.equal(ambiguous.reason, "AMBIGUOUS_FIELD");

  const none = probe(`<input name="search" value="hello">`);
  assert.equal(none.reason, "NO_SECRET_FIELD");
});

/* -------------------------------------------------------------- portal log */

test("portal incidents snapshot and restore across an engine restart", () => {
  let now = 50_000;
  const clock = () => now;
  const first = new HostIncidentLog(clock);
  first.note(
    { code: "CAPTCHA_REQUIRED", reason: "human check", retryable: false },
    "app.example.test",
  );
  const snapshot = first.snapshot();
  assert.equal(snapshot.length, 1);

  const second = new HostIncidentLog(clock);
  second.restore(snapshot);
  assert.ok(second.remaining("app.example.test") > 0);
  assert.equal(second.forget("app.example.test"), true);
  assert.equal(second.remaining("app.example.test"), 0);

  now += 400_000;
  const third = new HostIncidentLog(clock);
  third.restore(snapshot, now);
  assert.equal(third.snapshot().length, 0, "expired incidents do not come back");
});

/* ----------------------------------------------------------- sandbox surface */

test("the sandbox exposes capture, scopes, pin, verify and regenerate with host shapes", async () => {
  const calls = [];
  const fakePage = { captureSecret: async (options) => ({ via: "page", options }) };
  const factory = new Function(
    "__call",
    "globalThis",
    `${browserOpsSolverApi}; return {vault, __extendPageOpsSolver};`,
  );
  const { vault, __extendPageOpsSolver } = factory(
    async (request) => {
      calls.push(request);
      return request;
    },
    { page: fakePage },
  );
  const page = __extendPageOpsSolver({ tabId: 7 }, {});
  assert.equal(typeof page.captureSecret, "function");
  assert.equal(typeof page.selectFreeScopes, "function");
  assert.equal(typeof page.pinSignupDomain, "function");

  await page.captureSecret({ selector: "#k" });
  assert.deepEqual(calls.at(-1), { captureSecret: { target: { tabId: 7 }, selector: "#k" } });
  await page.selectFreeScopes();
  assert.deepEqual(calls.at(-1), { selectFreeScopes: { target: { tabId: 7 } } });
  await vault.verifyKey("example.com:api-key", "https://api.example.com/me");
  assert.deepEqual(calls.at(-1), {
    verifyKey: { handle: "example.com:api-key", verifyUrl: "https://api.example.com/me" },
  });
  await vault.regeneratePassword({ length: 12 }, "seed", 1);
  assert.deepEqual(calls.at(-1), {
    regeneratePassword: { policy: { length: 12 }, seed: "seed", level: 1 },
  });
  const via = await vault.captureFromSelector("#k", { name: "api-key" });
  assert.equal(via.via, "page");
  assert.equal(via.options.selector, "#k");

  // The page extension chain picks the ops-solver extender up when present.
  assert.match(browserPlaywrightApi, /__extendPageOpsSolver/);
  assert.match(browserPlaywrightApi, /typeof __extendPageOpsSolver === 'function'/);
});
