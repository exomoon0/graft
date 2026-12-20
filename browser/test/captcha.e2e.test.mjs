// Real Chrome: captcha.inspect detects the fixture stages and saves a cropped PNG;
// captcha.solve clears a simple checkbox with a human click and refuses to repeat a rejected
// stage, returning handoffRequired. Shares the harness in ./helpers/bridge-suite.mjs.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { bridgeSuite, cli, run } from "./helpers/bridge-suite.mjs";

function pngSize(path) {
  const data = readFileSync(path);
  assert.equal(data.subarray(1, 4).toString("ascii"), "PNG", "saved crop is a PNG");
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

bridgeSuite(
  "captcha.inspect / captcha.solve work locally in real Chrome",
  async (t, { env, siteUrl }) => {
    const base = `${siteUrl}captcha-widgets`;

    await t.test("inspect detects all fixture stages and saves a tight crop", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "captcha-inspect",
          `page = await browser.openTab(${JSON.stringify(base)});
           const result = await captcha.inspect();
           console.log("INSPECT " + JSON.stringify(result));`,
        ],
        { env },
      );
      const result = JSON.parse(/INSPECT (.*)/.exec(stdout)[1]);
      assert.equal(result.detected, true);
      assert.deepEqual(
        result.challenges.map((item) => item.stage),
        ["checkbox", "turnstile", "slider", "image-grid"],
      );
      assert.deepEqual(Object.keys(result.challenges[0]).sort(), [
        "autoSolvable",
        "bounds",
        "needsVision",
        "stage",
      ]);
      assert.match(result.imagePath, /captcha\/captcha-\d+\.png$/);
      assert.ok(existsSync(result.imagePath), `crop saved: ${result.imagePath}`);
      const size = pngSize(result.imagePath);
      assert.ok(size.width >= 300 && size.width < 1280, `tight crop width ${size.width}`);
      assert.ok(size.height >= 500 && size.height < 900, `tight crop height ${size.height}`);
    });

    await t.test("solve clicks a simple checkbox once and reports cleared", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "captcha-solve",
          `page = await browser.openTab(${JSON.stringify(base + "#checkbox")});
           const outcome = await captcha.solve({timeoutMs: 8000});
           const token = await page.evaluate(() => document.querySelector("[name=g-recaptcha-response]").value);
           console.log("SOLVED " + JSON.stringify({...outcome, token}));`,
        ],
        { env },
      );
      const result = JSON.parse(/SOLVED (.*)/.exec(stdout)[1]);
      assert.equal(result.solved, true);
      assert.equal(result.handoffRequired, false);
      assert.equal(result.reason, "cleared");
      assert.equal(result.stagesAttempted, 1);
      assert.equal(result.token, "token");
    });

    await t.test("a rejected stage is not repeated and hands off", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "captcha-reject",
          `page = await browser.openTab(${JSON.stringify(base + "#reject")});
           const first = await captcha.solve({timeoutMs: 700, maxStages: 3});
           const clicks1 = await page.evaluate(() => window.__rejectedClicks || 0);
           const second = await captcha.solve({timeoutMs: 700, maxStages: 3});
           const clicks2 = await page.evaluate(() => window.__rejectedClicks || 0);
           console.log("REJECT " + JSON.stringify({first, second, clicks1, clicks2}));`,
        ],
        { env },
      );
      const result = JSON.parse(/REJECT (.*)/.exec(stdout)[1]);
      assert.equal(result.first.solved, false);
      assert.equal(result.first.handoffRequired, true);
      assert.equal(result.first.reason, "stage-rejected");
      assert.equal(result.first.stagesAttempted, 1);
      assert.equal(result.first.attempts[0].outcome, "rejected");
      assert.equal(result.second.solved, false);
      assert.equal(result.second.handoffRequired, true);
      assert.equal(result.second.reason, "stage-rejected");
      assert.equal(result.second.stagesAttempted, 0);
      assert.equal(result.clicks1, 1);
      assert.equal(result.clicks2, 1, "the rejected stage is never clicked again");
    });
  },
);
