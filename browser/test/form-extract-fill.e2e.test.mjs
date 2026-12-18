// Real-Chrome checks for page.form()/site.form() extraction and the page.fillForm submit ladder:
// a native form and a legacy-handler form each submit exactly once, a handler that answers nothing
// fails FORM_SUBMIT_NO_RESPONSE, an ambiguous key fills nothing, fields are scrolled into view,
// and site.form/site.fillForm run the same implementation as the page's. The ladder's click
// sequence itself is unit-tested with mocked calls in packages/engine/test/form-extract.test.mjs.
// Run alone: node --test test/form-extract-fill.e2e.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
const run = promisify(execFile);

test(
  "page.form extracts typed forms; fillForm matches by name, submits once, and refuses ambiguity",
  {
    skip:
      !process.env.REQUIRE_E2E &&
      (!existsSync(chromePath) || !existsSync(extension) || !existsSync(cli)),
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "bue-form-"));
    const env = { ...process.env, BROWSERKIT_HOME: home, SITE_TO_API_HOME: join(home, "s2a") };
    const site = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      if (request.url === "/forms") {
        response.end(`<title>Forms</title>
          <form id="login" method="post" action="/login">
            <label>Username <input name="username" value="ada"></label>
            <label>Email address <input name="user_email" type="email"></label>
            <label>Password <input name="pw" type="password" value="do-not-print-me"></label>
            <label>Country <select name="country"><option>Canada</option><option selected>India</option></select></label>
            <fieldset><legend>Plan</legend>
              <label><input type="radio" name="plan" value="free"> Free</label>
              <label><input type="radio" name="plan" value="pro"> Pro</label>
            </fieldset>
            <input name="ghost" style="display:none">
            <input name="off" disabled>
            <button>Log in</button>
          </form>
          <form id="survey"><input name="topic" placeholder="Topic"><button type="button" disabled>Later</button></form>
          <div id="host"></div>
          <script>const r = document.getElementById('host').attachShadow({mode: 'open'});
            r.innerHTML = '<form id="shadowform"><label>Shadow field <input name="shadowq"></label><button>Shadow go</button></form>';</script>`);
        return;
      }
      if (request.url === "/legacy") {
        response.end(`<title>Legacy</title>
          <form id="legacy" onsubmit="return false">
            <label>Code <input name="code"></label>
            <button type="button" onclick="window.__submits = (window.__submits || 0) + 1; document.getElementById('out').textContent = 'Legacy done ' + document.querySelector('[name=code]').value + ' trusted=' + event.isTrusted">Send</button>
          </form><p id="out"></p>`);
        return;
      }
      if (request.url === "/dead") {
        response.end(`<title>Dead</title>
          <form id="dead">
            <label>Note <input name="note"></label>
            <button type="button" onclick="window.__submits = (window.__submits || 0) + 1; void 0">Send</button>
          </form>`);
        return;
      }
      if (request.url === "/ambig") {
        response.end(`<title>Ambiguous</title>
          <form id="a"><label>Email <input name="e1"></label><button>One</button></form>
          <form id="b"><label>Email <input name="e2"></label><button>Two</button></form>`);
        return;
      }
      if (request.url === "/scroll") {
        response.end(`<title>Scroll</title><div style="height:2800px"></div>
          <form id="end"><label>Near end <input name="nearend"></label><button>Go end</button></form>`);
        return;
      }
      response.end("<title>Home</title><p>Forms lab.</p>");
    });
    await new Promise((done) => site.listen(0, "127.0.0.1", done));
    const siteUrl = `http://127.0.0.1:${site.address().port}/`;
    const bridge = spawn(process.execPath, [cli, "serve"], { env, stdio: "ignore" });
    const profile = await mkdtemp(join(tmpdir(), "bue-form-chrome-"));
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
      const cell = (code) =>
        run(process.execPath, [cli, "repl", "--session", "formextract", code], { env });
      const json = (stdout, marker) =>
        JSON.parse(new RegExp(`${marker} (.*)`).exec(stdout)?.[1] ?? "null");

      // Extraction: typed fields per form, open shadow included, hidden/disabled out, password masked.
      const seen = await cell(`page = await browser.openTab(${JSON.stringify(siteUrl + "forms")});
        const forms = await page.form();
        const siteForms = await site.form();
        console.log("FORMS " + JSON.stringify({
          selectors: forms.map((f) => f.selector),
          siteSelectors: siteForms.map((f) => f.selector),
          login: forms[0],
          shadow: forms.find((f) => f.id === "shadowform") || null,
        }));`);
      const got = json(seen.stdout, "FORMS");
      assert.ok(got, seen.stdout + seen.stderr);
      assert.ok(!seen.stdout.includes("do-not-print-me"), "a live password reached the output");
      assert.deepEqual(got.selectors, ["#login", "#survey", "#shadowform"], seen.stdout);
      assert.deepEqual(
        got.siteSelectors,
        got.selectors,
        "site.form() is page.form() on the same tab",
      );
      const login = got.login;
      assert.equal(login.method, "post");
      assert.equal(login.submit.text, "Log in");
      assert.equal(login.submit.disabled, false);
      assert.ok(!login.fields.some((field) => ["ghost", "off"].includes(field.name)), seen.stdout);
      const email = login.fields.find((field) => field.name === "user_email");
      assert.equal(email.label, "Email address");
      assert.equal(email.type, "email");
      const country = login.fields.find((field) => field.name === "country");
      assert.deepEqual(
        country.options.map((option) => option.label),
        ["Canada", "India"],
      );
      assert.equal(country.currentValue, "India");
      const plan = login.fields.find((field) => field.name === "plan");
      assert.deepEqual(
        plan.options.map((option) => option.value),
        ["free", "pro"],
      );
      assert.equal(
        login.fields.find((field) => field.name === "pw").currentValue,
        "[15 characters, hidden]",
      );
      assert.equal(got.shadow.fields[0].name, "shadowq");
      assert.equal(got.shadow.submit.text, "Shadow go");

      // Fill by name (not label), through site.fillForm, and by a radio option value.
      const named = await cell(`await page.fillForm({user_email: 'named@x.test', plan: 'pro'});
        const viaSite = await site.fillForm({username: 'grace'});
        const after = (await page.form())[0].fields;
        const field = (name) => after.find((f) => f.name === name);
        console.log("NAMED " + JSON.stringify({
          email: field('user_email')?.currentValue,
          user: field('username')?.currentValue,
          plan: Boolean(after.find((f) => f.name === 'plan' && f.value === 'pro')?.checked || field('plan')?.currentValue === 'pro'),
        }));`);
      const filled = json(named.stdout, "NAMED");
      assert.deepEqual(
        filled,
        { email: "named@x.test", user: "grace", plan: true },
        named.stdout + named.stderr,
      );

      // The native form submits once through its extracted submit control.
      const native = await cell(`await page.goto(${JSON.stringify(siteUrl + "forms")});
        await page.fillForm({user_email: 'a@b.c'}, {submit: true, form: '#login'});
        console.log("NATIVE " + JSON.stringify({url: await page.evaluate(() => location.href)}));`);
      assert.match(
        json(native.stdout, "NATIVE")?.url ?? "",
        /\/login/,
        native.stdout + native.stderr,
      );

      // The legacy-handler form answers its click exactly once.
      const legacy = await cell(`await page.goto(${JSON.stringify(siteUrl + "legacy")});
        const done = await page.fillForm({code: 'XY1'}, {submit: true});
        console.log("LEGACY " + JSON.stringify({
          via: done.submit?.via, attempts: done.submit?.attempts,
          out: await page.evaluate(() => document.getElementById('out').textContent),
          submits: await page.evaluate(() => window.__submits || 0),
        }));`);
      const legacyGot = json(legacy.stdout, "LEGACY");
      assert.deepEqual(
        { out: legacyGot.out, submits: legacyGot.submits },
        { out: "Legacy done XY1 trusted=true", submits: 1 },
        legacy.stdout + legacy.stderr,
      );
      assert.equal(legacyGot.attempts, 1);

      // A control that answers nothing fails the ladder structured, claiming no success.
      const dead = await cell(`await page.goto(${JSON.stringify(siteUrl + "dead")});
        let error = "";
        try { await page.fillForm({note: 'hi'}, {submit: true, zeroChangeMs: 700}); } catch (e) { error = String(e.message || e); }
        console.log("DEAD " + JSON.stringify({
          code: error.startsWith("FORM_SUBMIT_NO_RESPONSE:"),
          mentionsCoordinate: error.includes("coordinate pointer click"),
          mentionsLegacy: error.includes("javascript:void(0)"),
          submits: await page.evaluate(() => window.__submits || 0),
        }));`);
      const deadGot = json(dead.stdout, "DEAD");
      assert.equal(deadGot.code, true, dead.stdout + dead.stderr);
      assert.equal(deadGot.mentionsCoordinate, true);
      assert.equal(deadGot.mentionsLegacy, true);
      // The handler itself ran (its counter moved) but produced no page change: both ladder
      // clicks reached it, and neither was reported as a success.
      assert.equal(deadGot.submits, 2, dead.stdout);

      // An ambiguous label refuses before filling anything.
      const ambig = await cell(`await page.goto(${JSON.stringify(siteUrl + "ambig")});
        let error = "";
        try { await page.fillForm({Email: 'x@y.test'}); } catch (e) { error = String(e.message || e); }
        console.log("AMBIG " + JSON.stringify({
          code: error.startsWith("FORM_FIELD_AMBIGUOUS:"),
          values: await page.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value)),
        }));`);
      const ambigGot = json(ambig.stdout, "AMBIG");
      assert.equal(ambigGot.code, true, ambig.stdout + ambig.stderr);
      assert.deepEqual(ambigGot.values, ["", ""]);

      // A field far down the page is scrolled into view before it is filled.
      const scrolled = await cell(`await page.goto(${JSON.stringify(siteUrl + "scroll")});
        await page.fillForm({nearend: 'bottom'});
        console.log("SCROLL " + JSON.stringify(await page.evaluate(() => {
          const r = document.querySelector('[name=nearend]').getBoundingClientRect();
          return {value: document.querySelector('[name=nearend]').value, inView: r.top >= 0 && r.bottom <= innerHeight, scrollY: Math.round(scrollY)};
        })));`);
      const scrollGot = json(scrolled.stdout, "SCROLL");
      assert.equal(scrollGot.value, "bottom", scrolled.stdout + scrolled.stderr);
      assert.equal(scrollGot.inView, true);
      assert.ok(scrollGot.scrollY > 0);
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

async function nativeBootstrap(env, message) {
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
