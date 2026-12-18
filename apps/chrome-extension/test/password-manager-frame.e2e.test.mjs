/* eslint-disable max-lines-per-function, complexity -- one end-to-end scenario with its fake Core and fixture extension */
// End to end in real headless Chrome with two extensions: the built Graft extension and a tiny
// fixture "password manager" that injects a real chrome-extension://<id>/dropdown.html iframe.
// Chrome refuses chrome.debugger.attach while another extension's frame is in the tab, so this
// proves the three honest paths:
//   1. a managed profile's loopback DevTools endpoint (Node-side raw CDP) drives the tab, clicks
//      the suggestion inside the other extension's iframe and fills the sign-in field, without
//      evicting anything and without the password ever reaching agent code;
//   2. a stock Chrome with no loopback port fails honestly and shows one hand-off card, never
//      claiming a popup menu opened or a click landed;
//   3. a signed-in dashboard carrying only a stray background frame evicts that frame and
//      retries attach automatically, even with passwordManagerAutofill on.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { BrowserRealmServer } from "@browserkit/engine/code-realm-server";
const { createLoopbackCdpHandler } = await import(
  new URL("../../../browser/packages/cdp/dist/index.js", import.meta.url).href
);
import { stopChild, waitForDebugPort } from "./browser-cdp-helper.mjs";
import { chromeForTestingPath } from "./browser-fixture-helper.mjs";

const chromePath = chromeForTestingPath();
const extension = resolve("apps/chrome-extension/native-dist");
const AUTOFILL_KEY = "graft-allow-password-manager-autofill";
const FIXTURE_PASSWORD = "fixture-manager-pw-8c1f";
const HANDOFF_MESSAGE = "Sign in with your password manager, then return control";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = process.env.GRAFT_TEST_DEBUG
  ? (...parts) => process.stderr.write(parts.join(" ") + String.fromCharCode(10))
  : () => {};

test(
  "two-extension password-manager frames: loopback fallback, honest hand-off, stray-frame eviction",
  {
    skip:
      existsSync(chromePath) && existsSync(extension)
        ? false
        : "Chrome for Testing or the built extension is missing",
  },
  async (t) => {
    const loginPage = `<!doctype html><title>Sign in</title>
<h1>Sign in</h1>
<form method="post" onsubmit="event.preventDefault(); location.href='/welcome';">
  <label>Email <input name="username" type="email" autocomplete="username" aria-label="Email"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" aria-label="Password"></label>
  <button type="submit">Sign in</button>
</form>`;
    const dashboardPage = `<!doctype html><title>Dashboard</title>
<h1>Your dashboard</h1><p>Signed in</p><button>Upgrade</button>`;
    const welcomePage = `<!doctype html><title>Welcome</title><h1>Welcome back</h1>`;
    const page = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (path === "/dashboard") return response.end(dashboardPage);
      if (path === "/welcome") return response.end(welcomePage);
      return response.end(loginPage);
    });
    await new Promise((done) => page.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${page.address().port}`;
    t.after(() => page.close());

    // The fixture extension: injects a visible suggestion iframe under the login field, two of
    // them when ?menus=2, and an invisible stray frame on the signed-in dashboard.
    const fixtureDir = await mkdtemp(join(tmpdir(), "graft-fixture-manager-"));
    await writeFile(
      join(fixtureDir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Fixture Password Manager",
        version: "1.0.0",
        content_scripts: [
          {
            matches: ["http://127.0.0.1/*"],
            js: ["content.js"],
            run_at: "document_idle",
          },
        ],
        web_accessible_resources: [
          { resources: ["dropdown.html"], matches: ["http://127.0.0.1/*"] },
        ],
      }),
    );
    await writeFile(
      join(fixtureDir, "dropdown.html"),
      `<!doctype html><meta charset="utf-8"><title>Fixture suggestion</title>
<style>html,body{margin:0;height:100%}button{display:block;width:100%;height:100%;border:0;background:#eef;font:14px system-ui;cursor:pointer}</style>
<button id="suggestion" type="button">fixture suggestion</button>
<script src="dropdown.js"></script>`,
    );
    await writeFile(
      join(fixtureDir, "dropdown.js"),
      `document.getElementById("suggestion").addEventListener("click", () => {
  parent.postMessage({ source: "fixture-manager", type: "pick" }, "*");
});`,
    );
    await writeFile(
      join(fixtureDir, "content.js"),
      `(() => {
  const path = location.pathname;
  const isLogin = path.startsWith("/login");
  const isDashboard = path.startsWith("/dashboard");
  if (!isLogin && !isDashboard) return;
  window.addEventListener("message", (event) => {
    if (!event.data || event.data.source !== "fixture-manager" || event.data.type !== "pick") return;
    const password = document.querySelector('input[type="password"]');
    const user = document.querySelector('input[name="username"], input[type="email"]');
    if (!password) return;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    if (user) { set.call(user, "fixture-user@example.net"); user.dispatchEvent(new Event("input", { bubbles: true })); }
    set.call(password, ${JSON.stringify(FIXTURE_PASSWORD)}); password.dispatchEvent(new Event("input", { bubbles: true }));
    document.body.dataset.fixturePicked = "1";
    try { localStorage.setItem("fixture-manager-picked", "1"); } catch {}
  });
  const mount = () => {
    if (isDashboard) {
      const frame = document.createElement("iframe");
      frame.src = chrome.runtime.getURL("dropdown.html");
      frame.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
      document.body.appendChild(frame);
      return;
    }
    const password = document.querySelector('input[type="password"]');
    if (!password) return;
    const menus = Math.max(1, Number(new URLSearchParams(location.search).get("menus") || "1"));
    const rect = password.getBoundingClientRect();
    for (let index = 0; index < menus; index++) {
      const frame = document.createElement("iframe");
      frame.src = chrome.runtime.getURL("dropdown.html");
      const top = rect.bottom + 6 + index * 130;
      frame.style.cssText =
        "position:absolute;left:" + (rect.left + scrollX) + "px;top:" + (top + scrollY) +
        "px;width:300px;height:120px;border:1px solid #999;z-index:2147483000;background:#fff";
      document.body.appendChild(frame);
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();`,
    );

    // The loopback port the daemon would resolve for a managed profile; undefined models a
    // stock everyday Chrome with no debugging endpoint.
    let loopbackPort;
    const core = await fakeCore(() => loopbackPort);
    const profile = await mkdtemp(join(tmpdir(), "graft-manager-frame-"));
    const both = `${extension},${fixtureDir}`;
    const chrome = spawn(
      chromePath,
      [
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        `--load-extension=${both}`,
        `--disable-extensions-except=${both}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--headless=new",
        ...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    try {
      const port = Number(await waitForDebugPort(profile));
      loopbackPort = port;
      log("port", port);
      const worker = await waitForTarget(port, (item) => item.url.endsWith("/service-worker.js"));
      const cdp = await connect(worker.webSocketDebuggerUrl);
      for (let i = 0; i < 100; i++) {
        const ready = await cdp("Runtime.evaluate", {
          expression: "typeof chrome?.runtime?.id",
          returnByValue: true,
        });
        if (ready.result?.result?.value === "string") break;
        await sleep(100);
      }
      await cdp("Runtime.evaluate", {
        expression: `chrome.runtime.sendNativeMessage = (_host, request, callback) => callback({
          kind: "native.bootstrap.result", protocolVersion: request.protocolVersion, ok: true,
          endpoint: "ws://127.0.0.1:${core.port}/graft/v1", connectionGrant: "${"A".repeat(43)}",
          expiresAt: Date.now() + 600000, daemonProtocolVersion: request.protocolVersion });
        chrome.storage.local.set({ ${JSON.stringify(AUTOFILL_KEY)}: true }).then(() => "saved");`,
        awaitPromise: true,
      });
      const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
      const browserCdp = await connect(version.webSocketDebuggerUrl);
      await browserCdp("Target.createTarget", { url: "about:blank" });
      await core.connected;

      const openTab = async (url) => {
        await browserCdp("Target.createTarget", { url });
        return core.target(url);
      };
      const tabPage = async (url) => {
        const item = await waitForTarget(
          port,
          (entry) => entry.type === "page" && entry.url === url,
        );
        const client = await connect(item.webSocketDebuggerUrl);
        const evaluate = async (expression) =>
          (
            await client("Runtime.evaluate", {
              expression,
              returnByValue: true,
              awaitPromise: true,
            })
          ).result?.result?.value;
        return { client, evaluate };
      };
      const frameCount = (evaluate) =>
        evaluate(`[...document.querySelectorAll('iframe[src^="chrome-extension://"]')].length`);

      await t.test(
        "loopback fallback clicks the manager suggestion and fills the field",
        async () => {
          const url = `${baseUrl}/login?tab=loopback`;
          const target = await openTab(url);
          const tab = await tabPage(url);
          for (let i = 0; i < 80 && (await frameCount(tab.evaluate)) < 1; i++) await sleep(100);
          assert.equal(await frameCount(tab.evaluate), 1, "fixture manager injected its iframe");

          const result = await core.run({
            chatId: randomUUID(),
            code: "await bu.signIn()",
            targets: [target],
          });
          assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 1500));
          assert.equal(result.value?.signedIn, true, JSON.stringify(result.value));
          assert.equal(result.value?.provider, "chrome");
          // The click landed inside the other extension's iframe (it posted the pick that filled
          // the form), the sign-in submitted and landed on the welcome page.
          const picked = await tab.evaluate(
            `[location.pathname, localStorage.getItem('fixture-manager-picked')]`,
          );
          assert.deepEqual(picked, ["/welcome", "1"]);
          // The password never reached agent code, steps or logs.
          assert.equal(
            JSON.stringify(result).includes(FIXTURE_PASSWORD),
            false,
            "the fixture password leaked into the cell result",
          );
        },
      );

      await t.test("no loopback port fails honestly and shows one hand-off card", async () => {
        loopbackPort = undefined;
        const url = `${baseUrl}/login?tab=stock`;
        const target = await openTab(url);
        const tab = await tabPage(url);
        for (let i = 0; i < 80 && (await frameCount(tab.evaluate)) < 1; i++) await sleep(100);
        assert.equal(await frameCount(tab.evaluate), 1);

        const result = await core.run({
          chatId: randomUUID(),
          code: "await bu.signIn()",
          targets: [target],
        });
        assert.ok(result.error, "the blocked sign-in failed instead of pretending");
        assert.match(result.error, /DEBUGGER_DETACHED/);
        assert.match(result.error, /visible extension popup was confirmed/);
        assert.match(result.error, /sign in with your password manager, then return control/);
        assert.doesNotMatch(result.error, /click delivered|signed in|menu opened/i);

        const banner = await handoffPage(port, url);
        assert.equal(await banner.present(), true, "the hand-off card is on the page");
        assert.equal(await banner.count(), 1, "exactly one hand-off card");
        assert.match(await banner.text(), new RegExp(HANDOFF_MESSAGE));

        // A second blocked step on the same tab does not stack a second card.
        const again = await core.run({
          chatId: randomUUID(),
          code: "await bu.state()",
          targets: [target],
        });
        assert.match(again.error ?? "", /DEBUGGER_DETACHED/);
        assert.equal(await banner.count(), 1, "still a single hand-off card");

        await banner.answer("done");
        for (let i = 0; i < 60 && (await banner.present()); i++) await sleep(100);
        assert.equal(await banner.present(), false, "the answered card went away");
      });

      await t.test("several visible manager frames hand off instead of guessing", async () => {
        loopbackPort = port;
        const url = `${baseUrl}/login?tab=ambiguous&menus=2`;
        const target = await openTab(url);
        const tab = await tabPage(url);
        for (let i = 0; i < 80 && (await frameCount(tab.evaluate)) < 2; i++) await sleep(100);
        assert.equal(await frameCount(tab.evaluate), 2, "two manager menus are on the page");

        const pending = core.run({
          chatId: randomUUID(),
          code: "await bu.signIn()",
          targets: [target],
        });
        const banner = await handoffPage(port, url);
        assert.equal(await banner.present(), true);
        assert.match(await banner.text(), new RegExp(HANDOFF_MESSAGE));
        assert.equal(await banner.count(), 1, "one card for the ambiguous choice");
        // No suggestion was clicked while the choice was ambiguous (this tab's own marker, not
        // the origin's localStorage shared with earlier tabs).
        const picked = `document.body?.dataset?.fixturePicked ?? null`;
        assert.equal(await tab.evaluate(picked), null);
        await banner.answer("done");
        const result = await pending;
        assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 1200));
        assert.equal(result.value?.signedIn, false);
        assert.equal(
          await tab.evaluate(picked),
          null,
          "still nothing clicked after the user took over",
        );
      });

      await t.test(
        "a stray background frame on a signed-in dashboard is evicted and attach retries",
        async () => {
          loopbackPort = undefined;
          const url = `${baseUrl}/dashboard?tab=stray`;
          const target = await openTab(url);
          const tab = await tabPage(url);
          for (let i = 0; i < 80 && (await frameCount(tab.evaluate)) < 1; i++) await sleep(100);
          assert.equal(await frameCount(tab.evaluate), 1, "the stray frame is on the dashboard");

          const result = await core.run({
            chatId: randomUUID(),
            code: "await bu.state()",
            targets: [target],
          });
          assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 1200));
          assert.match(String(result.output ?? ""), /button "Upgrade"/);
          assert.equal(
            await frameCount(tab.evaluate),
            0,
            "the stray foreign frame was removed from the non-login page",
          );
        },
      );
    } finally {
      await core.close().catch(() => {});
      await stopChild(chrome);
      await sleep(200);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
      await rm(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
    }
  },
);

async function fakeCore(getPort) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/graft/v1" });
  await new Promise((done) => server.once("listening", done));
  let socket;
  let tabs = [];
  const results = new Map();
  const waiting = [];
  const realms = new BrowserRealmServer(
    undefined,
    createLoopbackCdpHandler({ resolvePort: () => getPort() }),
  );
  const connected = new Promise((done) =>
    server.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (raw) => {
        const message = JSON.parse(String(raw));
        if (realms.handle(message, ws)) return;
        log("core <-", message.kind, message.error ?? "");
        if (message.kind === "auth.hello")
          ws.send(
            JSON.stringify({
              kind: "auth.ready",
              protocolVersion: message.protocolVersion,
              role: "extension-executor",
              connectionId: randomUUID(),
            }),
          );
        else if (message.kind === "browser.inventory.full") {
          tabs = message.tabs;
          ws.send(
            JSON.stringify({
              kind: "browser.inventory.applied",
              generation: message.generation,
              lastSequence: 0,
            }),
          );
          done();
        } else if (message.kind === "browser.inventory.delta") {
          if (message.delta.kind === "tab.upsert")
            tabs = [
              ...tabs.filter((tab) => tab.target.tabId !== message.delta.tab.target.tabId),
              message.delta.tab,
            ];
          ws.send(
            JSON.stringify({
              kind: "browser.inventory.applied",
              generation: message.generation,
              lastSequence: message.sequence,
            }),
          );
        } else if (message.kind === "browser.executor.heartbeat")
          ws.send(
            JSON.stringify({
              kind: "browser.executor.heartbeat.ack",
              clientInstanceId: message.clientInstanceId,
              browserRunId: message.browserRunId,
            }),
          );
        else if (message.kind === "browser.code.call") {
          // Credential asks get no saved login (the fixture uses Chrome's fallback path).
          ws.send(
            JSON.stringify({
              kind: "browser.code.reply",
              cellId: message.cellId,
              callId: message.callId,
              value: {},
            }),
          );
        } else if (message.kind === "browser.code.progress") {
          if (message.waitingForUser !== undefined) waiting.push(message.waitingForUser);
        } else if (message.kind === "browser.code.result") results.get(message.cellId)?.(message);
      });
    }),
  );
  return {
    port: server.address().port,
    waiting,
    connected,
    async target(url) {
      for (let i = 0; i < 80; i++) {
        const tab = tabs.find((item) => item.url === url && item.status === "complete");
        if (tab) return tab.target;
        await sleep(100);
      }
      throw new Error(`Fixture tab never appeared in the inventory: ${url}`);
    },
    run({ chatId, code, targets }) {
      const cellId = randomUUID();
      const result = new Promise((done) => results.set(cellId, done));
      socket.send(
        JSON.stringify({
          kind: "browser.code.run",
          cellId,
          chatId,
          toolCallId: "test",
          code,
          targets,
          timeoutMs: 30000,
        }),
      );
      return Promise.race([result, sleep(35000).then(() => ({ error: "test timeout" }))]);
    },
    async close() {
      await realms.close();
      server.close();
    },
  };
}

// Finds the fixture tab's hand-off card (the isolated-world ask) and acts as the user would.
async function handoffPage(port, url) {
  for (let i = 0; i < 100; i++) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    for (const item of targets.filter((entry) => entry.type === "page" && entry.url === url)) {
      const page = await connect(item.webSocketDebuggerUrl);
      const present = async () =>
        (
          await page("Runtime.evaluate", {
            expression: `Boolean(document.querySelector('[data-v-7f3a2c1e="ask"]'))`,
            returnByValue: true,
          })
        ).result?.result?.value === true;
      if (!(await present())) continue;
      const count = async () =>
        (
          await page("Runtime.evaluate", {
            expression: `document.querySelectorAll('[data-v-7f3a2c1e="ask"]').length`,
            returnByValue: true,
          })
        ).result?.result?.value ?? 0;
      const text = async () => {
        const document = await page("DOM.getDocument", { depth: -1, pierce: true });
        const parts = [];
        const walk = (node, inAsk) => {
          if (!node) return;
          const attributes = node.attributes ?? [];
          const pair = (name) => {
            const index = attributes.indexOf(name);
            return index >= 0 ? attributes[index + 1] : undefined;
          };
          const here = inAsk || (pair("data-v-7f3a2c1e") === "ask" && node.nodeName === "DIV");
          if (here && node.nodeType === 3 && node.nodeValue) parts.push(node.nodeValue);
          for (const child of node.children ?? []) walk(child, here);
          for (const root of node.shadowRoots ?? []) walk(root, here);
        };
        walk(document.result?.root, false);
        return parts.join(" ").replace(/\s+/g, " ").trim();
      };
      return {
        present,
        count,
        text,
        answer: async (answer) => {
          const nodes = await askNodes(page);
          const target = answer === "done" ? nodes.done : nodes.cancel;
          if (!target) throw new Error("Hand-off answer button not found");
          await callOnNode(page, target, "function () { this.click(); }");
        },
      };
    }
    await sleep(100);
  }
  throw new Error("Hand-off card never appeared");
}

/** The ask's buttons, including inside its closed shadow root. */
async function askNodes(page) {
  const document = await page("DOM.getDocument", { depth: -1, pierce: true });
  const nodes = {};
  const walk = (node, inAsk) => {
    if (!node) return;
    const attributes = node.attributes ?? [];
    const pair = (name) => {
      const index = attributes.indexOf(name);
      return index >= 0 ? attributes[index + 1] : undefined;
    };
    const here = inAsk || (pair("data-v-7f3a2c1e") === "ask" && node.nodeName === "DIV");
    const classes = (pair("class") ?? "").split(/\s+/);
    if (here && node.nodeName === "BUTTON" && classes.includes("done")) nodes.done = node;
    if (here && node.nodeName === "BUTTON" && classes.includes("cancel")) nodes.cancel = node;
    for (const child of node.children ?? []) walk(child, here);
    for (const root of node.shadowRoots ?? []) walk(root, here);
  };
  walk(document.result?.root, false);
  return nodes;
}

async function callOnNode(page, node, functionDeclaration, args = []) {
  const resolved = await page("DOM.resolveNode", { backendNodeId: node.backendNodeId });
  const objectId = resolved.result?.object?.objectId;
  if (!objectId) throw new Error("Hand-off node not resolvable");
  await page("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
  });
}

async function waitForTarget(port, match) {
  for (let i = 0; i < 100; i++) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(
      (r) => r.json(),
      () => [],
    );
    const found = targets.find(match);
    if (found) return found;
    await sleep(100);
  }
  throw new Error("Target not found");
}

function connect(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  return new Promise((ready) => {
    ws.onopen = () =>
      ready(
        (method, params = {}) =>
          new Promise((done) => {
            waiting.set(++id, done);
            ws.send(JSON.stringify({ id, method, params }));
          }),
      );
  });
}
