// Real headless Chrome against the local OAuth consent page: the GET response must send
// Referrer-Policy: same-origin and a CSP form-action that names the validated redirect origin,
// and a real button click must POST the form and follow the 302 to the external redirect_uri
// (Chrome enforces form-action on that redirect). The callback lives on a different loopback
// port, so the redirect is cross-origin exactly like a hosted MCP client's callback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
const { connectCdp, stopChild, waitForDebugPort } = await import(
  new URL("../../chrome-extension/test/browser-cdp-helper.mjs", import.meta.url).href
);
const { chromeForTestingPath } = await import(
  new URL("../../chrome-extension/test/browser-fixture-helper.mjs", import.meta.url).href
);
import {
  authorizePath,
  pkcePair,
  registerClient,
  startAuthorization,
  startOAuthServer,
} from "./oauth-test-helpers.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function launchChrome(folder) {
  const args = [
    `--user-data-dir=${folder}`,
    "--headless=new",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-gpu",
    "--disable-dev-shm-usage",
  ];
  if (process.platform === "linux" && (process.env.CI || process.getuid?.() === 0))
    args.push("--no-sandbox");
  args.push("about:blank");
  return spawn(chromeForTestingPath(), args, { windowsHide: true, stdio: "ignore" });
}

async function pageTarget(port) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      /* Chrome is still starting. */
    }
    await sleep(100);
  }
  throw new Error("Chrome did not expose a page target");
}

async function evaluate(cdp, expression) {
  const response = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails)
    throw new Error(`page script failed: ${JSON.stringify(response.exceptionDetails)}`);
  return response.result?.value;
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}: ${String(last)}`);
}

test("real Chrome consent form POST follows the cross-origin 302 redirect to the client callback", async (t) => {
  const ctx = await startOAuthServer(t);
  let callback;
  const received = new Promise((resolve) => {
    callback = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><title>callback</title><p>approved</p>");
      resolve(request.url ?? "");
    });
  });
  await new Promise((resolve) => callback.listen(0, "127.0.0.1", resolve));
  const callbackPort = callback.address().port;
  const redirectUri = `http://127.0.0.1:${callbackPort}/callback`;
  t.after(() => callback.close());

  const client = await registerClient(ctx.port, { redirect_uris: [redirectUri] });
  assert.equal(client.status, 201);
  const pkce = pkcePair();
  const started = await startAuthorization(ctx.port, client.json.client_id, redirectUri, pkce, {
    state: "chrome-e2e-state",
  });
  assert.equal(started.response.status, 200, started.response.text);
  assert.equal(started.response.headers["referrer-policy"], "same-origin");
  assert.match(
    started.response.headers["content-security-policy"],
    new RegExp(`form-action 'self' http://127\\.0\\.0\\.1:${callbackPort};`),
  );

  const folder = await mkdtemp(join(tmpdir(), "graft-oauth-chrome-"));
  const child = launchChrome(folder);
  let cdp;
  t.after(async () => {
    cdp?.socket.close();
    await stopChild(child);
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const debugPort = await waitForDebugPort(folder);
  const target = await pageTarget(debugPort);
  cdp = await connectCdp(target.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.bringToFront");

  const consentUrl = `http://127.0.0.1:${ctx.port}${authorizePath(started.params)}`;
  const navigation = await cdp.send("Page.navigate", { url: consentUrl });
  assert.equal(navigation.errorText, undefined);
  await waitFor(
    () =>
      evaluate(
        cdp,
        `document.readyState === 'complete' && !!document.querySelector('button[value="approve"]')`,
      ),
    15_000,
    "the consent page form",
  );

  const button = await evaluate(
    cdp,
    `(() => { const b = document.querySelector('button[value="approve"]'); const r = b.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`,
  );
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: button.x,
    y: button.y,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: button.x,
    y: button.y,
    button: "left",
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: button.x,
    y: button.y,
    button: "left",
    clickCount: 1,
  });

  const callbackPath = await Promise.race([
    received,
    sleep(15_000).then(() => {
      throw new Error("the consent POST never reached the cross-origin callback (CSP blocked it?)");
    }),
  ]);
  const callbackUrl = new URL(callbackPath, redirectUri);
  assert.equal(callbackUrl.pathname, "/callback");
  assert.match(callbackUrl.searchParams.get("code") ?? "", /^graft_code_/);
  assert.equal(callbackUrl.searchParams.get("state"), "chrome-e2e-state");
  await waitFor(
    () =>
      evaluate(cdp, `location.origin === ${JSON.stringify(`http://127.0.0.1:${callbackPort}`)}`),
    10_000,
    "Chrome to land on the callback origin",
  );
});
