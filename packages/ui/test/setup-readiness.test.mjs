import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SetupReadinessSettings,
  relaunchGuidanceText,
  setupReadinessCards,
} from "../dist/setup-readiness.js";

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

const readyInput = {
  connected: true,
  missingChromeFlags: [],
  platform: "macOS",
  passwordManagerAutofill: true,
  backgroundMode: true,
};

test("readiness cards are all ready when Chrome, the manager, background mode and daemon are", () => {
  const cards = setupReadinessCards(readyInput);
  assert.deepEqual(
    cards.map((card) => card.key),
    ["silent-debugger", "password-manager", "background", "daemon"],
  );
  assert.deepEqual(
    cards.map((card) => card.ready),
    [true, true, true, true],
  );
  assert.equal(cards[0].command, undefined);
  assert.equal(cards[3].command, undefined);
});

test("each skipped card states its honest tradeoff and how to fix it", () => {
  const cards = setupReadinessCards({
    connected: false,
    missingChromeFlags: ["--silent-debugger-extension-api"],
    platform: "macOS",
    passwordManagerAutofill: false,
    backgroundMode: false,
  });
  const byKey = Object.fromEntries(cards.map((card) => [card.key, card]));
  assert.equal(byKey["silent-debugger"].ready, false);
  assert.match(byKey["silent-debugger"].command, /open -na "Google Chrome" --args/);
  assert.match(byKey["silent-debugger"].command, /--silent-debugger-extension-api/);
  assert.match(byKey["silent-debugger"].skipText, /started debugging this browser/);
  assert.equal(byKey["password-manager"].ready, false);
  assert.equal(byKey["password-manager"].switchKey, "passwordManagerAutofill");
  assert.match(byKey["password-manager"].skipText, /cover your password manager popup/);
  assert.equal(byKey.background.ready, false);
  assert.equal(byKey.background.switchKey, "backgroundMode");
  assert.match(byKey.background.skipText, /yank Chrome to the front/);
  assert.equal(byKey.daemon.ready, false);
  assert.equal(byKey.daemon.command, "graft doctor");
});

test("a Windows-only flag never leaks into a macOS relaunch command", () => {
  const [silent] = setupReadinessCards({
    ...readyInput,
    missingChromeFlags: [
      "--silent-debugger-extension-api",
      "--disable-features=CalculateNativeWinOcclusion",
    ],
    platform: "macOS",
  });
  assert.equal(silent.ready, false);
  assert.doesNotMatch(silent.command, /CalculateNativeWinOcclusion/);
});

test("the settings section renders every card with its live status", () => {
  store.clear();
  const html = renderToStaticMarkup(
    createElement(SetupReadinessSettings, {
      connected: false,
      missingChromeFlags: ["--silent-debugger-extension-api"],
      platform: "macOS",
    }),
  );
  assert.match(html, /Setup &amp; Chrome Readiness/);
  assert.match(html, /Hide Chrome&#x27;s debugger banner/);
  assert.match(html, /Needs attention/);
  assert.match(html, /Copy command/);
  assert.match(html, /Use your password manager/);
  assert.match(html, /cover your password manager popup/);
  // Background mode defaults on: its card starts ready (green) with the switch checked.
  assert.match(html, /Run in the background without stealing focus/);
  assert.match(html, /data-ready="true"/);
  assert.match(html, /Local helper \(daemon\) connection/);
  assert.match(html, /graft doctor/);
});

test("with a daemon relaunch handler the debugger card offers one Relaunch Chrome button, not a copyable command", () => {
  store.clear();
  const html = renderToStaticMarkup(
    createElement(SetupReadinessSettings, {
      connected: true,
      missingChromeFlags: ["--silent-debugger-extension-api"],
      platform: "macOS",
      onRelaunchChrome: async () => "relaunched",
      onVerifyChromeFlags: async () => true,
    }),
  );
  assert.match(html, /Relaunch Chrome/);
  assert.doesNotMatch(html, /Copy command/);
  // Guidance and Verify appear only after a successful relaunch, so neither shows yet.
  assert.doesNotMatch(html, /pin this one/);
  assert.doesNotMatch(html, />Verify</);
});

test("the post-relaunch guidance line is the platform's one-line pinning instruction", () => {
  assert.equal(
    relaunchGuidanceText("macOS"),
    "Unpin the old Chrome from your Dock and pin this one (Right-click -> Options -> Keep in Dock), then click Verify.",
  );
  assert.equal(
    relaunchGuidanceText("Windows"),
    "Unpin old Chrome from Taskbar and pin this window, then click Verify.",
  );
  assert.match(relaunchGuidanceText("Linux"), /app list/);
});
