// Two named profiles from `graft browsers launch`, the same local site in both at once:
// a marker stored under the site's origin in one profile is invisible in the other and
// survives that profile's stop+launch. No real accounts: the marker is the auth stand-in.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromeForTestingPath } from "./browser-fixture-helper.mjs";
import { connectCdp } from "./browser-cdp-helper.mjs";

const chromePath = chromeForTestingPath();
process.env.GRAFT_CHROME_NO_SANDBOX = "1";

let ProfileManager;
try {
  ({ ProfileManager } = await import("../../cli/dist/profile-manager.js"));
} catch {
  ProfileManager = undefined;
}

async function pageWsUrl(port) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome is still starting.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("Chrome did not expose a page target");
}

async function openAndRead(port, url, expression) {
  const cdp = await connectCdp(await pageWsUrl(port));
  try {
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url });
    // The fixture has no subresources; wait until its marker element exists.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const reply = await cdp.send("Runtime.evaluate", {
        expression: `document.getElementById('ready') !== null`,
        returnByValue: true,
      });
      if (reply.result.value) break;
      if (Date.now() > deadline) throw new Error(`fixture did not load at ${url}`);
      await new Promise((done) => setTimeout(done, 200));
    }
    const reply = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.exceptionDetails) throw new Error(JSON.stringify(reply.exceptionDetails));
    return reply.result.value;
  } finally {
    cdp.socket.close();
  }
}

test(
  "two named profiles keep the same site's storage apart, each across a relaunch",
  {
    skip:
      existsSync(chromePath) && ProfileManager
        ? false
        : "Chrome for Testing or the built CLI is missing",
    timeout: 180_000,
  },
  async () => {
    const fixture = createServer((_request, reply) => {
      reply.writeHead(200, { "content-type": "text/html" });
      reply.end("<div id=ready>fixture</div>");
    });
    await new Promise((done) => fixture.listen(0, "127.0.0.1", done));
    const site = `http://127.0.0.1:${fixture.address().port}/`;
    const dataDir = await mkdtemp(join(tmpdir(), "graft-two-profiles-"));
    const manager = new ProfileManager({
      dataDir,
      // The real launcher, the real Chrome binary: only discovery is pointed at the test copy.
      findChrome: async () => chromePath,
      extensionDir: async () => undefined,
    });
    const launched = [];
    try {
      const alpha = await manager.launch("testalpha", { headless: true });
      const beta = await manager.launch("testbeta", { headless: true });
      launched.push(alpha, beta);
      assert.notEqual(alpha.port, beta.port);
      assert.notEqual(alpha.userDataDir, beta.userDataDir);
      assert.equal(alpha.status, "running");
      assert.equal(beta.status, "running");

      await openAndRead(alpha.port, site, `localStorage.setItem('who', 'alpha'); 'set'`);
      await openAndRead(beta.port, site, `localStorage.setItem('who', 'beta'); 'set'`);

      assert.equal(await openAndRead(alpha.port, site, `localStorage.getItem('who')`), "alpha");
      assert.equal(await openAndRead(beta.port, site, `localStorage.getItem('who')`), "beta");

      // Stop+launch alpha: its own storage persists, beta's is untouched by the restart.
      await manager.stop("testalpha");
      const relaunched = await manager.launch("testalpha", { headless: true });
      assert.equal(relaunched.reused, undefined);
      assert.equal(
        await openAndRead(relaunched.port, site, `localStorage.getItem('who')`),
        "alpha",
      );
      assert.equal(await openAndRead(beta.port, site, `localStorage.getItem('who')`), "beta");

      // A duplicate launch reuses the running Chrome instead of starting a second one.
      const again = await manager.launch("testalpha", { headless: true });
      assert.equal(again.reused, true);
      assert.equal(again.pid, relaunched.pid);
    } finally {
      await manager.stop("testalpha").catch(() => undefined);
      await manager.stop("testbeta").catch(() => undefined);
      // A Chrome the manager lost track of must not outlive the test.
      for (const entry of launched) {
        try {
          process.kill(entry.pid, "SIGKILL");
        } catch {
          // Already stopped.
        }
      }
      await new Promise((done) => fixture.close(done));
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => undefined,
      );
    }
  },
);
