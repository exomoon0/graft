import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import {
  OUTCOME_CODES,
  DoorGate,
  isOutcomeCode,
  classifyRefusalMessage,
} from "@browserkit/protocol";
import { classifyOutcomeError, REPLAY_OUTCOME_CODES } from "@browserkit/site-mapper/runtime";
import { browserControlsApi } from "../dist/code-api-controls.js";
import {
  detectRefDrift,
  formatStaleDelta,
  latestSnapshotDelta,
  recordSnapshotDelta,
  resetSnapshotRegistry,
} from "../dist/native-browser-snapshot-registry.js";
import { pageChangedError, refDriftError } from "../dist/observe/actionability-errors.js";
import { TabLockError, assertTabLocks, setTabLocks } from "../dist/native-browser-tab-locks.js";
import {
  classifyBotChallenge,
  detectDoorFromCookies,
  recordDoorClearanceFromCookies,
  shouldRelaunchForDoor,
} from "../dist/bot-challenge.js";

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, `unterminated ${name}`);
  return source.slice(start, end);
}

function runPageOverlay(html, arg = { token: "o1", accept: false }) {
  const { document, window } = parseHTML(html);
  const shown = () => ({ width: 400, height: 300 });
  for (const el of document.querySelectorAll("*")) {
    if (!el.getBoundingClientRect) el.getBoundingClientRect = shown;
    else el.getBoundingClientRect = shown;
  }
  const fnSource = extractFunction(browserControlsApi, "__pageOverlay");
  const fn = new Function(
    "document",
    "innerWidth",
    "innerHeight",
    "getComputedStyle",
    `return (${fnSource});`,
  )(document, 1280, 720, (el) => ({
    visibility: "visible",
    display: "block",
    opacity: "1",
    position: el.getAttribute?.("data-pos") || "fixed",
  }));
  return fn(arg);
}

// --- G01: Decision-safe multilingual overlay dismissal guard ---

test("G01: rejects multilingual cookie banners safely", () => {
  const cases = [
    ["DE", "Wir verwenden Cookies", "Alle ablehnen"],
    ["FR", "Nous utilisons des cookies", "Tout refuser"],
    ["ES", "Usamos cookies", "Rechazar todo"],
    ["JA", "クッキーを使用します", "すべて拒否"],
    ["KO", "쿠키를 사용합니다", "모두 거부"],
    ["ZH", "我们使用 Cookie", "全部拒绝"],
  ];
  for (const [lang, body, buttonText] of cases) {
    const html = `<html><body><div role="dialog"><p>${body}</p><button type="button">${buttonText}</button></div></body></html>`;
    const hit = runPageOverlay(html, { token: "t1", accept: false });
    assert.ok(
      hit && !hit.blocked,
      `${lang}: expected safe reject click, got ${JSON.stringify(hit)}`,
    );
    assert.equal(hit.kind, "cookie");
  }
});

test("G01: strictly rejects type=submit and decisive pay/delete/confirm buttons", () => {
  const submitHtml = `<html><body><div role="dialog"><p>Cookie consent preferences</p><form><button type="submit">Reject all</button><button>Reject all</button></form></div></body></html>`;
  const submitHit = runPageOverlay(submitHtml, { token: "t2", accept: false });
  assert.ok(submitHit?.blocked, "submit buttons must never be clicked");

  const payHtml = `<html><body><div role="dialog"><p>Cookie consent</p><button type="button">Pay now</button><button type="button">Delete account</button><button type="button">Confirm</button></div></body></html>`;
  const payHit = runPageOverlay(payHtml, { token: "t3", accept: true });
  assert.ok(payHit?.blocked, "hard-decisive buttons must never be clicked even with accept:true");

  const confirmHtml = `<html><body><div role="dialog"><p>Cookie consent</p><button type="button">Confirm</button></div></body></html>`;
  const confirmHit = runPageOverlay(confirmHtml, { token: "t4", accept: false });
  assert.ok(confirmHit?.blocked, "soft-decisive buttons must be rejected when accept:false");
});

test("G01: skips dialogs holding controls under wait or protected selectors", () => {
  const busyHtml = `<html><body><div role="dialog" aria-busy="true"><p>Cookie consent</p><button type="button">Reject all</button></div></body></html>`;
  assert.equal(runPageOverlay(busyHtml, { token: "t5", accept: false }), null);

  const waitHtml = `<html><body><div role="dialog"><p>Cookie consent</p><span data-wait-hold="1">loading</span><button type="button">Reject all</button></div></body></html>`;
  assert.equal(runPageOverlay(waitHtml, { token: "t6", accept: false }), null);

  const protectedHtml = `<html><body><div role="dialog" id="checkout-modal"><p>Cookie consent</p><button type="button">Reject all</button></div></body></html>`;
  assert.equal(
    runPageOverlay(protectedHtml, {
      token: "t7",
      accept: false,
      protectedSelectors: ["#checkout-modal"],
    }),
    null,
  );
});

test("G01: __dismissOverlays enforces bounded click budget", async () => {
  const start = browserControlsApi.indexOf("async function __dismissOverlays(");
  const end = browserControlsApi.indexOf("// Page-side: a gate layer");
  assert.ok(start >= 0 && end > start);
  let clicks = 0;
  let rounds = 0;
  const dismiss = new Function(
    "__overlayRound",
    `${browserControlsApi.slice(start, end)}\nreturn __dismissOverlays;`,
  )(async () => {
    rounds++;
    return {
      kind: "promo",
      label: `Close ${rounds}`,
      act: async () => {
        clicks++;
      },
      cleared: async () => true,
    };
  });
  const res = await dismiss({ tabId: 1 }, { maxClicks: 2 });
  assert.equal(clicks, 2);
  assert.equal(res.dismissed.length, 2);
  assert.match(res.left?.why ?? "", /click budget exhausted \(2\)/);
});

// --- G02: Fresh delta inside STALE_REF + shifted-row / unnamed-to-named drift guard ---

test("G02: detectRefDrift catches role_changed, unnamed_to_named, renamed, and shifted_row", () => {
  assert.deepEqual(
    detectRefDrift({ role: "button", name: "Save" }, { role: "button", name: "Save" }),
    { drifted: false },
  );
  assert.equal(
    detectRefDrift({ role: "button", name: "" }, { role: "button", name: "Delete" }).reason,
    "unnamed_to_named",
  );
  assert.equal(
    detectRefDrift({ role: "button", name: "Archive" }, { role: "button", name: "Delete" }).reason,
    "renamed",
  );
  assert.equal(
    detectRefDrift({ role: "link", name: "Open" }, { role: "button", name: "Open" }).reason,
    "role_changed",
  );
  assert.equal(
    detectRefDrift(
      { role: "button", name: "Remove", rowIndex: 1 },
      { role: "button", name: "Remove", rowIndex: 2 },
    ).reason,
    "shifted_row",
  );
  assert.equal(
    detectRefDrift(
      { role: "button", name: "Remove", rowKey: "row-a" },
      { role: "button", name: "Remove", rowKey: "row-b" },
    ).reason,
    "shifted_row",
  );
});

test("G02: STALE_REF embeds bounded fresh read-only delta snapshot", () => {
  resetSnapshotRegistry();
  const entries = Array.from({ length: 20 }, (_, i) => ({
    ref: `e${i + 1}`,
    role: "button",
    name: `Action number ${i + 1} with a descriptive label`,
  }));
  recordSnapshotDelta("tab:1", entries);
  const delta = latestSnapshotDelta("tab:1");
  assert.ok(delta);
  assert.ok(delta.split("\n").length <= 8);
  assert.ok(delta.length <= 600);
  assert.equal(formatStaleDelta([]), "");

  const err = pageChangedError("e4", { delta });
  assert.equal(err.message, "STALE_REF");
  assert.match(err.detail, /Fresh delta \(read-only\):/);
  assert.match(err.detail, /e1 button/);

  const driftErr = refDriftError(
    "e9",
    { reason: "unnamed_to_named", detail: 'unnamed -> "Delete"' },
    delta,
  );
  assert.equal(driftErr.message, "STALE_REF");
  assert.match(driftErr.detail, /unnamed_to_named/);
  assert.match(driftErr.detail, /Fresh delta \(read-only\):/);
});

// --- G03: Unified closed refusal/outcome taxonomy + persisted Door TTL gate ---

test("G03: unified OUTCOME_CODES covers all replay and refusal codes", () => {
  for (const code of REPLAY_OUTCOME_CODES) {
    assert.ok(isOutcomeCode(code), `missing replay code ${code}`);
  }
  for (const required of [
    "door",
    "origin_outside_scope",
    "tab_read_only",
    "permission_read_only",
    "consent_required",
    "binding_stale",
    "background_unavailable",
    "blocked",
    "interactive_challenge",
  ]) {
    assert.ok(OUTCOME_CODES.includes(required), `missing required code ${required}`);
  }
  assert.equal(classifyRefusalMessage("TAB_READ_ONLY: blocked"), "tab_read_only");
  assert.equal(classifyRefusalMessage("TAB_ORIGIN_BLOCKED: nope"), "origin_outside_scope");
  assert.equal(classifyRefusalMessage("consent_required"), "consent_required");
  assert.equal(classifyOutcomeError(new Error("background_unavailable")), "background_unavailable");
});

test("G03: assertTabLocks throws typed TabLockError with code and next_call", async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    declarativeNetRequest: { updateSessionRules: async () => undefined },
    storage: { session: { get: async () => ({}), set: async () => undefined } },
    tabs: { onRemoved: { addListener: () => undefined } },
  };
  try {
    await setTabLocks(901, { readOnly: true, allowedOrigins: ["https://allowed.example"] });
    await assert.rejects(
      () => assertTabLocks(901, { op: "click", target: { tabId: 901 } }),
      (err) =>
        err instanceof TabLockError &&
        err.code === "tab_read_only" &&
        /^TAB_READ_ONLY:/.test(err.message) &&
        Boolean(err.detail?.next_call),
    );
    await assert.rejects(
      () =>
        assertTabLocks(901, {
          op: "navigate",
          target: { tabId: 901 },
          url: "https://other.example/",
        }),
      (err) =>
        err instanceof TabLockError &&
        err.code === "origin_outside_scope" &&
        /^TAB_ORIGIN_BLOCKED:/.test(err.message) &&
        Boolean(err.detail?.next_call),
    );
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("G03: classifyBotChallenge attaches unified refusal code and DoorGate prevents redundant relaunches", async () => {
  const passive = classifyBotChallenge({ title: "Just a moment..." });
  assert.equal(passive.kind, "non-interactive");
  assert.equal(passive.code, "door");
  assert.equal(passive.detail?.next_call, "waitOutBotChallenge");

  const interactive = classifyBotChallenge({ captchaWidget: true });
  assert.equal(interactive.kind, "interactive");
  assert.equal(interactive.code, "interactive_challenge");

  const blocked = classifyBotChallenge({ title: "Access Denied", textLength: 200 });
  assert.equal(blocked.kind, "block");
  assert.equal(blocked.code, "blocked");

  const backing = new Map();
  const storage = {
    get: async (k) => backing.get(k),
    set: async (k, v) => {
      backing.set(k, v);
    },
  };
  let now = 1_000_000;
  const gate1 = new DoorGate(storage, "doors", () => now);
  assert.equal(await shouldRelaunchForDoor("https://example.test/page", gate1, now), true);

  const detected = detectDoorFromCookies("foo=1; cf_clearance=abc123; bar=2", 60);
  assert.deepEqual(detected, { kind: "cloudflare", credential: "cf_clearance", maxAge: 60 });
  await recordDoorClearanceFromCookies("https://example.test/page", "cf_clearance=abc123", {
    maxAge: 60,
    gate: gate1,
    now,
  });

  // New gate instance reading from persisted storage still respects live clearance TTL.
  const gate2 = new DoorGate(storage, "doors", () => now);
  assert.equal(
    await shouldRelaunchForDoor("https://example.test/other", gate2, now + 30_000),
    false,
  );
  assert.equal(await gate2.isClearanceLive("https://example.test", now + 30_000), true);
  // Once expired past maxAge, relaunch is permitted again.
  assert.equal(
    await shouldRelaunchForDoor("https://example.test/other", gate2, now + 61_000),
    true,
  );
  assert.equal(await gate2.isClearanceLive("https://example.test", now + 61_000), false);
});
