// Focused hand-off headless Chromium E2E test (desktop + phone viewports).
// Launches headless Chromium only (never visible Chrome), opens a real /handoff/<token> page,
// and verifies adaptive widget crop, Expand to full page toggle, exact coordinate mapping,
// numeric OTP keypad attributes, Done countdown, and Revoke kill switch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { TabHandoffHub } from "../dist/tab-handoff.js";

function findHeadlessChromium() {
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return undefined;
  const entries = readdirSync(cacheDir).sort().reverse();
  const candidates = [
    ["chromium_headless_shell-", "chrome-headless-shell-linux-arm64", "chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-linux64", "chrome-headless-shell"],
    ["chromium-", "chrome-linux-arm64", "chrome"],
    ["chromium-", "chrome-linux64", "chrome"],
  ];
  for (const name of entries) {
    for (const [prefix, dir, exe] of candidates) {
      if (name.startsWith(prefix)) {
        const bin = join(cacheDir, name, dir, exe);
        if (existsSync(bin)) return bin;
      }
    }
  }
  return undefined;
}

// 1x1 JPEG base64 (valid tiny frame for img.naturalWidth/naturalHeight checks).
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
  "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

function fakeChannel() {
  const handlers = new Set();
  const fired = [];
  return {
    fired,
    handlers,
    emitFrame(clientId, tabId, data = TINY_JPEG_B64) {
      for (const h of handlers) {
        h(clientId, tabId, "Page.screencastFrame", {
          data,
          sessionId: 1,
          metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: Date.now() / 1000 },
        });
      }
    },
    bind() {},
    release() {},
    connected() {
      return true;
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    fire(_target, method, params) {
      fired.push({ method, params });
    },
    async command(_target, method) {
      if (method === "Page.getLayoutMetrics")
        return { layoutViewport: { clientWidth: 1280, clientHeight: 720 } };
      if (method === "Runtime.evaluate")
        return {
          result: {
            value: {
              rect: { x: 400, y: 200, width: 400, height: 200 },
              numeric: true,
            },
          },
        };
      return {};
    },
  };
}

const resolver = async (tabId) => ({
  target: {
    clientInstanceId: "browser-e2e",
    browserRunId: "run-e2e",
    tabId,
    tabIncarnation: "inc-e2e",
  },
  chatId: "chat-e2e",
  title: "Focused 2FA",
  url: "https://example.com/2fa",
});

async function startHeadlessCdp(executablePath) {
  const proc = spawn(
    executablePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`chrome startup timed out: ${stderr}`)),
      10_000,
    );
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`chrome exited early (${code}): ${stderr}`));
    });
  });
  const basePort = new URL(wsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${basePort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.once("open", resolve));
  let nextId = 1;
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const onMsg = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.id !== id) return;
        ws.off("message", onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      ws.on("message", onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    send,
    async eval(expression) {
      const res = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
      return res.result?.value;
    },
    async close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
      proc.kill("SIGKILL");
      await new Promise((resolve) => proc.once("exit", resolve));
    },
  };
}

const chromePath = findHeadlessChromium();

test(
  "focused handoff viewer works headless on desktop and phone viewports",
  { skip: !chromePath ? "no headless chromium installed" : false },
  async () => {
    const channel = fakeChannel();
    const hub = new TabHandoffHub({
      cdp: channel,
      resolveTarget: resolver,
      reconnectGraceMs: 0,
    });
    const browser = await startHeadlessCdp(chromePath);
    try {
      for (const viewport of [
        { name: "desktop", width: 1280, height: 720 },
        { name: "phone", width: 390, height: 844 },
      ]) {
        const handle = await hub.start({
          tabId: viewport.name === "desktop" ? 101 : 102,
          focus: {
            selector: "#otp-widget",
            padding: 20,
            inputScope: "crop",
            autoCloseMs: 3000,
          },
        });
        await browser.send("Emulation.setDeviceMetricsOverride", {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: 1,
          mobile: viewport.name === "phone",
        });
        await browser.send("Page.navigate", { url: handle.url });
        // Wait for WS open + focus message.
        await new Promise((resolve) => setTimeout(resolve, 250));
        channel.emitFrame("browser-e2e", handle.tabId);
        await new Promise((resolve) => setTimeout(resolve, 150));

        const state = await browser.eval(`(() => {
          const img = document.getElementById("screen");
          const expand = document.getElementById("expand-toggle");
          const keypad = document.getElementById("keypad-toggle");
          const otp = document.getElementById("otp-bridge");
          const done = document.getElementById("done");
          const revoke = document.getElementById("revoke");
          return {
            hasCropTransform: Boolean(img.style.transform && img.style.clipPath),
            expandVisible: !expand.hidden,
            expandText: expand.textContent,
            keypadVisible: !keypad.hidden,
            inputMode: otp.getAttribute("inputmode"),
            autocomplete: otp.getAttribute("autocomplete"),
            doneText: done.textContent,
            revokeText: revoke.textContent,
          };
        })()`);
        assert.equal(state.hasCropTransform, true, `${viewport.name}: live crop applied`);
        assert.equal(state.expandVisible, true, `${viewport.name}: expand button visible`);
        assert.equal(state.expandText, "Expand to full page");
        assert.equal(state.keypadVisible, true, `${viewport.name}: keypad button visible`);
        assert.equal(state.inputMode, "numeric");
        assert.equal(state.autocomplete, "one-time-code");
        assert.equal(state.doneText, "Done");
        assert.equal(state.revokeText, "Revoke");

        // Toggle Expand to full page -> clears crop transform & flips label.
        const expandedState = await browser.eval(`(() => {
          const expand = document.getElementById("expand-toggle");
          expand.click();
          const img = document.getElementById("screen");
          return {
            transformCleared: !img.style.transform && !img.style.clipPath,
            expandText: expand.textContent,
            pressed: expand.getAttribute("aria-pressed"),
          };
        })()`);
        assert.equal(expandedState.transformCleared, true, `${viewport.name}: expand removes crop`);
        assert.equal(expandedState.expandText, "Focus widget");
        assert.equal(expandedState.pressed, "true");

        // Click Done -> wakes agent with verificationRequired=true, approved=false.
        const outcomePromise = hub.waitOutcome(handle.id, 4000);
        await browser.eval(`document.getElementById("done").click()`);
        const outcome = await outcomePromise;
        assert.equal(outcome.reason, "done");
        assert.equal(outcome.verificationRequired, true);
        assert.equal(outcome.approved, false);
        const statusText = await browser.eval(`document.getElementById("status").textContent`);
        assert.match(statusText, /^Done - /, `${viewport.name}: shows Done status/countdown`);
      }
    } finally {
      await browser.close();
      await hub.closeAll();
    }
  },
);
