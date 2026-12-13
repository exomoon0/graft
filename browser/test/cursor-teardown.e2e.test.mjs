// After a cell ends — normally, by throwing, by its tab closing mid-cell, or by the daemon
// link dropping mid-cell — no cursor host remains on the page. The host is the closed-shadow
// element whose inline style is position:fixed / z-index:2147483647 / contain:strict; the
// purple glow (.g), the wing cursor (.c) and the pill (.p) only ever live inside it, so zero
// hosts means zero glow and zero cursor elements. Run alone with a built browser workspace:
// CHROME_PATH=/usr/bin/google-chrome node --test test/cursor-teardown.e2e.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromePort } from "./helpers/chrome-port.mjs";
import WebSocket from "ws";

const candidates = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  resolve("../.slice0-audit/chrome-for-testing-157.0.8103.78/chrome-win64/chrome.exe"),
].filter(Boolean);
const chromePath = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
const extension = resolve("apps/extension/build");
const cli = resolve("apps/bridge/dist/cli.js");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const HOSTS =
  "[...document.documentElement.children].filter((n) => n.style.zIndex === '2147483647' && n.style.contain === 'strict').length";
const pageHtml = `<title>Teardown</title><button id="go" onclick="document.title='continued'">Go</button>`;

test(
  "no cursor or glow host survives normal, error, tab-close and daemon-drop endings",
  { skip: !process.env.REQUIRE_E2E && !existsSync(chromePath), timeout: 240_000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "bue-cursor-teardown-"));
    const env = { ...process.env, BROWSERKIT_HOME: home, SITE_TO_API_HOME: join(home, "s2a") };
    const site = createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(pageHtml);
    });
    await new Promise((done) => site.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${site.address().port}/`;
    const bridge = spawn(process.execPath, [cli, "serve"], { env, stdio: "ignore" });
    const profile = await mkdtemp(join(tmpdir(), "bue-cursor-teardown-chrome-"));
    let chrome;
    const pages = new Map();
    try {
      await waitFor(async () => JSON.parse(await readFile(join(home, "bridge.json"), "utf8")));
      chrome = spawn(chromePath, chromeArgs(profile), { stdio: "ignore" });
      const port = await connectExtension(profile, env);
      const hosts = async (url) => evalValue(await pageFor(port, pages, url), HOSTS);
      const waitHosts = async (url, check, label) =>
        waitFor(async () => {
          const count = await hosts(url);
          if (!check(count)) throw new Error(`${label}: hosts=${count}`);
          return count;
        }, 20_000);

      // Normal completion and a thrown error both rest the cell's tabs in finalize.
      for (const [mode, tail] of [
        ["normal", ""],
        ["error", 'throw new Error("boom");'],
      ]) {
        const url = `${base}?mode=${mode}`;
        const run = repl(url, tail);
        const done = spawn(process.execPath, [cli, "repl", "--session", "teardown-" + mode, run], {
          env,
        });
        const output = collect(done);
        await exitOf(done, 60_000);
        assert.match(output(), /HOSTS_DURING 1\b/, `${mode}: cursor host present mid-cell`);
        assert.equal(await waitHosts(url, (n) => n === 0, mode), 0, `${mode} left a host`);
      }

      // Tab closed mid-cell: the cell fails against a gone tab and nothing resurrects on a
      // fresh tab at the same address.
      const closeUrl = `${base}?mode=tabclose`;
      const closeRun = spawn(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "teardown-close",
          repl(closeUrl, "await page.waitForTimeout(60000);"),
        ],
        { env },
      );
      collect(closeRun);
      await waitHosts(closeUrl, (n) => n >= 1, "tabclose during cell");
      const closeTarget = await targetFor(port, closeUrl);
      await browserSend(port, "Target.closeTarget", { targetId: closeTarget });
      await exitOf(closeRun, 30_000).catch(() => closeRun.kill());
      assert.equal(await targetFor(port, closeUrl, true), undefined, "closed tab target remains");
      const freshUrl = `${base}?mode=tabclose-fresh`;
      const fresh = await pageFor(port, pages, freshUrl, closeUrl);
      assert.equal(
        await waitFor(async () => {
          const count = await evalValue(fresh, HOSTS);
          if (count) throw new Error("fresh tab hosts=" + count);
          return count;
        }, 10_000),
        0,
        "fresh tab grew a cursor host",
      );

      // Daemon link drops mid-cell: the extension releases its sessions itself.
      const dropUrl = `${base}?mode=daemon-drop`;
      const dropRun = spawn(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "teardown-drop",
          repl(dropUrl, "await page.waitForTimeout(60000);"),
        ],
        { env },
      );
      const dropOutput = collect(dropRun);
      // Kill only once the cell is actually mid-wait (click done, HOSTS_DURING printed), not
      // merely once the glow host appears: the host is painted at attach, while openTab is
      // still finishing, and a link drop there trips RUN_RESET in finishOpen, whose tab is
      // then discarded by design — the tab this stage must observe releasing its host.
      await waitFor(async () => {
        if (!/HOSTS_DURING 1\b/.test(dropOutput())) throw new Error("drop cell not mid-wait yet");
        return true;
      }, 60_000);
      await waitHosts(dropUrl, (n) => n >= 1, "daemon-drop during cell");
      bridge.kill();
      assert.equal(await waitHosts(dropUrl, (n) => n === 0, "daemon-drop"), 0);
      dropRun.kill();
    } finally {
      chrome?.kill();
      bridge.kill();
      site.close();
      await sleep(200);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
    }
  },
);

function repl(url, tail) {
  return `page = await browser.openTab(${JSON.stringify(url)});
    await page.click('text=Go');
    console.log("HOSTS_DURING " + (await page.evaluate(() => ${HOSTS})));
    ${tail}`;
}

function collect(child) {
  let text = "";
  child.stdout?.on("data", (chunk) => (text += chunk));
  child.stderr?.on("data", (chunk) => (text += chunk));
  return () => text;
}

function exitOf(child, ms) {
  return Promise.race([
    new Promise((done) => child.once("exit", done)),
    sleep(ms).then(() => {
      throw new Error("repl did not exit");
    }),
  ]);
}

async function pageFor(port, pages, url, createFrom) {
  const cached = pages.get(url);
  if (cached) return cached;
  const targetId = createFrom
    ? (await browserSend(port, "Target.createTarget", { url })).result.targetId
    : await targetFor(port, url);
  const found = await waitFor(async () => {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    const listed = targets.find((item) => item.id === targetId);
    if (!listed) throw new Error("target not listed yet");
    return listed;
  });
  const page = connect(found.webSocketDebuggerUrl);
  await page.opened;
  await waitFor(async () => {
    if ((await evalValue(page, "document.readyState").catch(() => "")) !== "complete")
      throw new Error("loading");
  });
  pages.set(url, page);
  return page;
}

async function targetFor(port, url, gone = false) {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const found = targets.find((item) => item.type === "page" && item.url === url);
  if (gone) return found?.id;
  if (!found) throw new Error("no target for " + url);
  return found.id;
}

let browserSession;
async function browserSend(port, method, params = {}) {
  if (!browserSession) {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
    browserSession = connect(version.webSocketDebuggerUrl);
    await browserSession.opened;
  }
  return browserSession.send(method, params);
}

async function evalValue(page, expression) {
  const result = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.result?.exceptionDetails)
    throw new Error(result.result.exceptionDetails.exception?.description ?? "evaluate failed");
  return result.result.result.value;
}

function chromeArgs(profile) {
  return [
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    `--load-extension=${extension}`,
    `--disable-extensions-except=${extension}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--headless=new",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

async function connectExtension(profile, env) {
  const port = await chromePort(profile);
  const worker = await waitFor(async () => {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    const found = targets.find((item) => /\/service[-_]worker\.js$/.test(item.url));
    if (!found) throw new Error("no worker yet");
    return found;
  }, 60000);
  const reply = await nativeBootstrap(env);
  const cdp = connect(worker.webSocketDebuggerUrl);
  await cdp.opened;
  await waitFor(async () => {
    const ready = await cdp.send("Runtime.evaluate", {
      expression: "typeof chrome?.runtime?.id",
      returnByValue: true,
    });
    if (ready.result?.result?.value !== "string") throw new Error("worker not ready");
  });
  await cdp.send("Runtime.evaluate", {
    expression: `chrome.runtime.sendNativeMessage = (_host, request, callback) => callback(${JSON.stringify(reply)});`,
  });
  await browserSend(port, "Target.createTarget", { url: "about:blank" });
  await waitFor(async () => {
    const { stdout } = await runCli(env, ["status"]);
    if (!/1 browser/.test(stdout)) throw new Error(stdout);
  }, 30000);
  return port;
}

function runCli(env, args) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    child.on("error", reject);
    child.on("close", () => resolveDone({ stdout: text }));
  });
}

function nativeBootstrap(env) {
  return new Promise((resolveReply, reject) => {
    const host = spawn(
      process.execPath,
      [cli, "chrome-extension://dmlgohfphkbenjopdphcojgjeidlmajj/"],
      { env },
    );
    const chunks = [];
    host.stdout.on("data", (chunk) => chunks.push(chunk));
    host.on("error", reject);
    host.on("close", () => {
      const buffer = Buffer.concat(chunks);
      resolveReply(JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString("utf8")));
    });
    const body = Buffer.from(
      JSON.stringify({
        kind: "native.bootstrap",
        protocolVersion: { major: 1, minor: 6 },
        clientInstanceId: "091b9308-1ee9-420e-b71f-a564a5a27701",
        browserRunId: "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8",
      }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    host.stdin.end(Buffer.concat([header, body]));
  });
}

async function waitFor(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      return await check();
    } catch (error) {
      last = error;
      await sleep(200);
    }
  }
  throw last ?? new Error("timed out");
}

function connect(url) {
  const socket = new WebSocket(url);
  let id = 0;
  const waiting = new Map();
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id === undefined) return;
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const opened = new Promise((done) => socket.once("open", done));
  return {
    opened,
    send: async (method, params = {}) => {
      await opened;
      const callId = ++id;
      socket.send(JSON.stringify({ id: callId, method, params }));
      return new Promise((done) => waiting.set(callId, done));
    },
  };
}
