// Real-Chrome checks for page controls: clearing pop-ups and emulating a phone.
// Run alone: node --test test/page-controls.e2e.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { chromePort } from "./helpers/chrome-port.mjs";

const chromePath =
  process.env.CHROME_PATH ??
  resolve("../.slice0-audit/chrome-for-testing-157.0.8103.78/chrome-win64/chrome.exe");
const extension = resolve("apps/extension/build");
const cli = resolve("apps/bridge/dist/cli.js");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const execFileAsync = promisify(execFile);
// A repl cell that throws prints its error on stdout and exits 1; keep that output in the failure.
const run = (...args) =>
  execFileAsync(...args).catch((error) => {
    error.message += `\nstdout:\n${error.stdout ?? ""}\nstderr:\n${error.stderr ?? ""}`;
    throw error;
  });

test(
  "overlays.dismiss rejects a cookie notice and closes a promotion; emulate serves the phone page",
  {
    skip:
      !process.env.REQUIRE_E2E &&
      (!existsSync(chromePath) || !existsSync(extension) || !existsSync(cli)),
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "bue-controls-"));
    const env = { ...process.env, BROWSERKIT_HOME: home, SITE_TO_API_HOME: join(home, "s2a") };
    const site = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      if (request.url === "/item") {
        response.end(
          "<title>Lamp</title><main><h1>Desk lamp</h1><p>A warm brass desk lamp with a heavy base, a soft fabric shade and a long cord, ready to ship today.</p></main>",
        );
        return;
      }
      if (request.url === "/missing") {
        response.statusCode = 404;
        response.end("<title>Not found</title>404 Not Found");
        return;
      }
      if (request.url === "/checked-actions") {
        response.end(`<title>Checked actions</title>
          <button onclick="document.querySelector('#wrong').textContent='clicked outside'">Save</button>
          <p id="wrong">untouched</p><p id="receipt">Pending</p>
          <dialog open aria-modal="true" role="dialog">
            <button onclick="setTimeout(() => {document.querySelector('#receipt').textContent='Saved';}, 220)">Save</button>
            <label>Tag <input id="tag" onkeydown="if(event.key==='Enter'){document.querySelector('#chip').textContent=this.value;this.value='';}"></label>
            <p id="chip"></p>
          </dialog>`);
        return;
      }
      if (request.url === "/form") {
        response.end(`<title>Apply</title><form onsubmit="event.preventDefault();document.body.innerHTML='Thanks, '+this.email.value+' from '+this.country.value+(this.agree.checked?' (agreed)':'')+(this.news.checked?' (news)':'')">
          <label>Email <input name="email"></label>
          <label>Country <select name="country"><option>Canada</option><option>India</option></select></label>
          <label><input type="checkbox" name="agree"> I agree</label>
          <label><input type="checkbox" name="news" style="position:absolute;opacity:0;width:0;height:0"> Newsletter</label>
          <button>Continue</button></form><script src="/app.js"></script>`);
        return;
      }
      if (request.url === "/login") {
        // The button stands in for a person typing their password into the page.
        response.end(`<title>Sign in</title><label>New password <input type="password" id="mine"></label>
          <label>Password <input type="password" id="pw"></label>
          <button onclick="pw.value='typed-by-a-person-123'">Remember me</button>`);
        return;
      }
      if (request.url === "/app.js") {
        response.setHeader("content-type", "text/javascript");
        response.end(
          [
            "var x = 1;",
            "function signRequest(body) { return 'sig-' + body.length; }",
            "indexedDB.open('shop', 1).onupgradeneeded = (e) => e.target.result.createObjectStore('cart').put({sku: 7}, 'a');",
          ].join("\n"),
        );
        return;
      }
      const mobile = /iPhone|Mobile/.test(request.headers["user-agent"] ?? "");
      response.end(
        `<meta name="viewport" content="width=device-width"><title>Shop</title><p id="served">${mobile ? "phone page" : "desktop page"}</p>
         <div id="cookies" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#eee">
           We use cookies to improve your experience.
           <button onclick="window.choice='accept';this.parentNode.remove()">Accept all</button>
           <button onclick="window.choice='reject';this.parentNode.remove()">Reject all</button>
         </div>
         <div id="promo" role="dialog" style="position:fixed;top:20%;left:20%;width:400px;height:200px;background:#fff">
           Get 10% off! Subscribe to our newsletter.
           <button aria-label="Close" onclick="this.parentNode.remove()">×</button>
         </div>`,
      );
    });
    await new Promise((done) => site.listen(0, "127.0.0.1", done));
    const siteUrl = `http://127.0.0.1:${site.address().port}/`;
    const bridge = spawn(process.execPath, [cli, "serve"], { env, stdio: "ignore" });
    const profile = await mkdtemp(join(tmpdir(), "bue-controls-chrome-"));
    let chrome;
    try {
      await waitFor(async () => JSON.parse(await readFile(join(home, "bridge.json"), "utf8")));
      chrome = spawn(
        chromePath,
        [
          `--user-data-dir=${profile}`,
          "--remote-debugging-port=0",
          `--load-extension=${extension}`,
          `--disable-extensions-except=${extension}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--headless=new",
          ...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
          "about:blank",
        ],
        { stdio: "ignore" },
      );
      await connectExtension(profile, env);
      const siteHost = new URL(siteUrl).host;
      const abilities = join(home, "s2a", "sites", siteHost.replace(/:/g, "_"), "abilities");
      await mkdir(abilities, { recursive: true });
      await writeFile(
        join(abilities, "find_lamp.json"),
        JSON.stringify({
          name: "find_lamp",
          kind: "read",
          inputs: { type: "object", properties: { query: { type: "string" } } },
          ways: [{ kind: "page", collect: {} }],
        }),
      );
      const cell = (code) =>
        run(process.execPath, [cli, "repl", "--session", "controls", code], { env });
      const cleared = await cell(`page = await browser.openTab(${JSON.stringify(siteUrl)});
        const result = await page.overlays.dismiss();
        console.log("CLEARED " + JSON.stringify({result, choice: await page.evaluate(() => window.choice ?? null), left: await page.evaluate(() => document.querySelectorAll('#cookies,#promo').length)}));`);
      // Opening a mapped site names its abilities, so the agent need not click through it.
      const escapedHost = siteHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(
        cleared.stdout,
        new RegExp(`\\[site\\] ${escapedHost} is mapped.*find_lamp\\(query\\)`),
        cleared.stdout,
      );
      const out = JSON.parse(/CLEARED (.*)/.exec(cleared.stdout)?.[1] ?? "null");
      assert.ok(out, cleared.stdout + cleared.stderr);
      assert.equal(out.choice, "reject", cleared.stdout);
      assert.equal(out.left, 0, cleared.stdout);
      const form = await cell(`await page.goto(${JSON.stringify(siteUrl + "form")});
        const filled = await page.fillForm({Email: 'a@b.c', Country: 'India', 'I agree': true, Newsletter: true}, {submit: 'Continue', expect: 'Thanks'});
        console.log("FORM " + JSON.stringify({ok: filled.ok, text: await page.evaluate(() => document.body.innerText)}));`);
      const sent = JSON.parse(/FORM (.*)/.exec(form.stdout)?.[1] ?? "null");
      assert.ok(sent?.ok, form.stdout + form.stderr);
      // The Newsletter box is a zero-size input inside its label: the click goes through the
      // label, and the checked state must be read from the control, never the label.
      assert.match(sent.text, /Thanks, a@b\.c from India \(agreed\) \(news\)/, form.stdout);
      // DevTools: sources search finds where a site builds its signature; storage lists IndexedDB.
      const tools = await cell(`await page.waitForTimeout(300);
        console.log("TOOLS " + JSON.stringify({src: await page.sources({search: 'signRequest('}), store: await page.storage()}));`);
      const found = JSON.parse(/TOOLS (.*)/.exec(tools.stdout)?.[1] ?? "null");
      assert.equal(found?.src.hits[0]?.line, 2, tools.stdout + tools.stderr);
      assert.match(found.src.hits[0].file, /app\.js/, tools.stdout);
      assert.deepEqual(
        found.store.indexedDB[0]?.stores,
        [{ name: "cart", count: 1 }],
        tools.stdout,
      );
      // A password the agent did not type blocks arbitrary page code until cleared or reloaded.
      const locked = await cell(`await page.goto(${JSON.stringify(siteUrl + "login")});
        const trial = async () => { try { return await page.evaluate(() => document.title); } catch (error) { return /browser-owned password|SECRET_ON_PAGE/i.test(String(error.message)) ? "blocked" : String(error.message).slice(0, 40); } };
        await page.fill('#mine', 'agent-chosen-pass');
        const own = await trial();
        const ownValue = await page.evaluate(() => document.getElementById('mine').value);
        await page.getByRole('button', {name: 'Remember me'}).click();
        const person = await trial();
        let leaked = "none";
        try { leaked = await page.evaluate(() => document.getElementById('pw').value); } catch (error) { leaked = /browser-owned password|SECRET_ON_PAGE/i.test(String(error.message)) ? "blocked" : String(error.message).slice(0, 40); }
        await page.reload();
        console.log("LOCK " + JSON.stringify({own, ownValue, person, leaked, reloaded: await trial()}));`);
      assert.equal(locked.stdout.includes("typed-by-a-person-123"), false, locked.stdout);
      assert.deepEqual(
        JSON.parse(/LOCK (.*)/.exec(locked.stdout)?.[1] ?? "null"),
        {
          own: "Sign in",
          ownValue: "agent-chosen-pass",
          person: "blocked",
          leaked: "blocked",
          reloaded: "Sign in",
        },
        locked.stdout + locked.stderr,
      );

      // A fresh tab: the login cell's typed password left this tab's vault candidate pending, and a
      // button click with one asks the user to save it — the hand-off card can cover the dialog's
      // field. The checked actions run on their own tab, so the vault never intervenes.
      const checked =
        await cell(`const modal = await browser.openTab(${JSON.stringify(siteUrl + "checked-actions")});
        await modal.snapshot({pin: true});
        const out = await modal.actionReceipt({kind: 'click', target: {role: 'button', name: 'Save'}}, {
          scope: 'activeDialog', expect: {kind: 'text', selector: '#receipt', contains: 'Saved'}
        });
        const batch = await modal.batch([{action:'chip',target:'#tag',value:'alpha',chipSelector:'#chip',
          before:{target:'#receipt',text:'Saved'},after:{target:'#chip',text:'alpha'}}]);
        const result = {out, batch, wrong: await modal.peek(() => document.querySelector('#wrong').textContent)};
        await modal.close();
        console.log("CHECKED " + JSON.stringify(result));`);
      const checkedResult = JSON.parse(/CHECKED (.*)/.exec(checked.stdout)?.[1] ?? "null");
      assert.equal(checkedResult?.out.verification, "satisfied", checked.stdout + checked.stderr);
      assert.equal(checkedResult?.wrong, "untouched", checked.stdout);
      assert.equal(checkedResult?.batch.steps[0].committed, true, checked.stdout);
      // A sweep names each URL's outcome: a real page is ok, a 404 is dead.
      const swept =
        await cell(`const s = await browser.sweep([${JSON.stringify(siteUrl + "item")}, ${JSON.stringify(siteUrl + "missing")}], {wait: true});
        console.log("SWEEP " + JSON.stringify((s.results || []).map((r) => r.value?.outcome ?? r.outcome)));`);
      const outcomes = JSON.parse(/SWEEP (.*)/.exec(swept.stdout)?.[1] ?? "null");
      assert.deepEqual(outcomes, ["ok", "dead"], swept.stdout + swept.stderr);
      // A watcher's keyed diff: the first call is the baseline, later calls name what moved.
      const diff = await cell(`browser.changes('rows', [{id: 1, p: 5}, {id: 2}]);
        console.log("DIFF " + JSON.stringify(browser.changes('rows', [{id: 1, p: 4}, {id: 3}])));`);
      const moved = JSON.parse(/DIFF (.*)/.exec(diff.stdout)?.[1] ?? "null");
      assert.deepEqual(moved?.new, [{ id: 3 }], diff.stdout + diff.stderr);
      assert.deepEqual(moved.gone, [{ id: 2 }], diff.stdout);
      assert.equal(moved.changed[0].after.p, 4, diff.stdout);
      await cell(`await page.goto(${JSON.stringify(siteUrl)})`);
      const phone = await cell(`await page.emulate({device: 'iPhone', colorScheme: 'dark'});
        console.log("PHONE " + JSON.stringify(await page.evaluate(() => ({served: document.getElementById('served').textContent, width: innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches, touch: navigator.maxTouchPoints}))));`);
      const shown = JSON.parse(/PHONE (.*)/.exec(phone.stdout)?.[1] ?? "null");
      assert.ok(shown, phone.stdout + phone.stderr);
      assert.equal(shown.served, "phone page", phone.stdout);
      assert.ok(shown.width < 500, phone.stdout);
      assert.equal(shown.dark, true, phone.stdout);
      assert.ok(shown.touch > 0, phone.stdout);
      const reset = await cell(`await page.emulate({reset: true}); await page.reload();
        console.log("RESET " + JSON.stringify(await page.evaluate(() => ({width: innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches}))));`);
      const back = JSON.parse(/RESET (.*)/.exec(reset.stdout)?.[1] ?? "null");
      assert.ok(back && back.width > 500, reset.stdout + reset.stderr);
    } finally {
      chrome?.kill();
      bridge.kill();
      site.close();
      await sleep(300);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => {},
      );
    }
  },
);

async function connectExtension(profile, env) {
  const port = await chromePort(profile);
  const worker = await waitFor(async () => {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    const found = targets.find((item) => item.url.endsWith("/service-worker.js"));
    if (!found) throw new Error("no worker yet");
    return found;
  }, 60000);
  const reply = await nativeBootstrap(env);
  const cdp = await connect(worker.webSocketDebuggerUrl);
  await waitFor(async () => {
    const ready = await cdp("Runtime.evaluate", {
      expression: "typeof chrome?.runtime?.id",
      returnByValue: true,
    });
    if (ready.result?.result?.value !== "string") throw new Error("worker not ready");
  });
  await cdp("Runtime.evaluate", {
    expression: `chrome.runtime.sendNativeMessage = (_host, request, callback) => callback(${JSON.stringify(reply)});`,
  });
  const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
  const browser = await connect(version.webSocketDebuggerUrl);
  await browser("Target.createTarget", { url: "about:blank" });
  await waitFor(async () => {
    const { stdout } = await run(process.execPath, [cli, "status"], { env });
    if (!/1 browser/.test(stdout)) throw new Error(stdout);
  }, 30000);
  return cdp;
}

function nativeBootstrap(env, message) {
  return new Promise((resolveReply, reject) => {
    const host = spawn(
      process.execPath,
      [cli, "chrome-extension://dmlgohfphkbenjopdphcojgjeidlmajj/"],
      {
        env,
      },
    );
    const chunks = [];
    host.stdout.on("data", (chunk) => chunks.push(chunk));
    host.on("error", reject);
    host.on("close", () => {
      const buffer = Buffer.concat(chunks);
      resolveReply(JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString("utf8")));
    });
    const body = Buffer.from(
      JSON.stringify(
        message ?? {
          kind: "native.bootstrap",
          protocolVersion: { major: 1, minor: 6 },
          clientInstanceId: "091b9308-1ee9-420e-b71f-a564a5a27701",
          browserRunId: "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8",
        },
      ),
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
      await sleep(150);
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
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const opened = new Promise((done) => socket.once("open", done));
  return async (method, params = {}) => {
    await opened;
    return new Promise((done) => {
      waiting.set(++id, done);
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
}
