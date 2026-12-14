// Real Chrome: a background tab reports visibilityState 'hidden' (the state third-party
// password managers skip). A plain page.bringToFront() is held back in background mode and
// the tab stays hidden; only the explicit {bringToFront: true} opt-in flips it visible.
// Run alone, from browser/: node --test test/bring-to-front.e2e.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { missingChrome, readLine, startBridgeChrome } from "./helpers/bridge-chrome.mjs";

const html = `<!doctype html><title>Front</title><body><h1>Sign in</h1></body>`;

test(
  "bringToFront: held by default in background mode, visible only on the explicit opt-in",
  { skip: missingChrome() },
  async () => {
    const site = createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(html);
    });
    await new Promise((done) => site.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${site.address().port}`;
    const chrome = await startBridgeChrome("bring-to-front");
    try {
      const out = await chrome.repl(cell(origin));
      const text = `${out.stdout}\n${out.stderr}`;
      const seen = readLine(text, "FRONT");
      assert.ok(seen, text);
      assert.equal(seen.before, "hidden", text);
      assert.equal(seen.held.heldInBackground, true, text);
      assert.equal(seen.held.active, false, text);
      assert.equal(seen.afterHeld, "hidden", text);
      assert.equal(seen.front.active, true, text);
      assert.equal(seen.front.previousVisibilityState, "hidden", text);
      assert.equal(seen.after, "visible", text);
    } finally {
      await chrome.stop();
      site.close();
    }
  },
  240000,
);

function cell(origin) {
  return `const page = await browser.openTab(${JSON.stringify(`${origin}/`)}, {space: 'tabs'});
const before = await page.evaluate(() => document.visibilityState);
const held = await page.bringToFront();
const afterHeld = await page.evaluate(() => document.visibilityState);
const front = await page.bringToFront({bringToFront: true});
const after = await page.evaluate(() => document.visibilityState);
console.log('FRONT ' + JSON.stringify({before, held, afterHeld, front, after}));`;
}
