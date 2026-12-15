// End to end split of the bridge suite: extracted data, MCP, media, sessions, workflows, boosts,
// skills, screenshots and sign-in. Shares the harness in ./helpers/bridge-suite.mjs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bridgeSuite, cli, mcpClient, PNG, run } from "./helpers/bridge-suite.mjs";

bridgeSuite(
  "agents drive real Chrome: data, MCP, media, sessions and saved flows",
  async (t, { env, home, siteUrl, worker }) => {
    await t.test("page.data reports a partial source list", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "partial-data",
          `page = await browser.openTab(${JSON.stringify(siteUrl + "partial-data")});
            const summary = await page.data({summary: true});
            console.log("DATA " + JSON.stringify({partial: summary.partial, notes: summary.notes}));`,
        ],
        { env },
      );
      const result = JSON.parse(/DATA (.*)/.exec(stdout)[1]);
      assert.equal(result.partial, true);
      assert.match(result.notes.join(" "), /JSON-LD|JSON script/);
    });

    await t.test("learned lines only name operations the cell caused", async () => {
      const first = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "learn",
          // localhost is a fresh mapped site here: earlier tests map 127.0.0.1, so their
          // known operations would keep this cell's search from being announced as learned.
          `page = await browser.openTab(${JSON.stringify(siteUrl.replace("127.0.0.1", "localhost") + "learn")});
            await page.waitFor(() => window.__loaded);
            await page.getByRole("button", { name: "Load lamps" }).click();`,
        ],
        { env },
      );
      const second = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "learn",
          `const operations = await siteMapper.operations(new URL(page.url()).host);
            console.log("OPS " + JSON.stringify(operations.map((operation) => operation.id)));`,
        ],
        { env },
      );
      const stdout = first.stdout + second.stdout;
      const learned = stdout.split(/\r?\n/).filter((line) => line.startsWith("Learned on "));
      assert.ok(
        learned.some((line) => /search/i.test(line)),
        stdout,
      );
      assert.ok(
        learned.every((line) => !/checkout|animation/i.test(line)),
        `unrelated page-load operations were announced:\n${learned.join("\n")}`,
      );
      const operations = JSON.parse(/OPS (.*)/.exec(stdout)[1]);
      assert.ok(
        operations.some((id) => /checkout/i.test(id)),
        `the unrelated operations are still listed: ${stdout}`,
      );
      assert.ok(operations.some((id) => /animation/i.test(id)));
    });

    await t.test("MCP lists the tools and runs browser_code", async () => {
      const mcp = mcpClient(env);
      try {
        const init = await mcp.call("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
        });
        assert.equal(init.serverInfo.name, "browserkit");
        const listed = await mcp.call("tools/list", {});
        assert.deepEqual(
          listed.tools.map((tool) => tool.name),
          [
            "browser_code",
            "browser_tabs",
            "browser_context",
            "browser_action",
            "crawl",
            "site_mapper",
          ],
        );
        const crawled = await mcp.call("tools/call", {
          name: "crawl",
          arguments: { action: "scrape", url: siteUrl, render: "static" },
        });
        assert.match(crawled.content[0].text, /Shop/, JSON.stringify(crawled));
        const called = await mcp.call("tools/call", {
          name: "browser_code",
          arguments: {
            code: `const p = await browser.openTab(${JSON.stringify(siteUrl)}); (await p.fetchJson('/api/items')).items.length`,
          },
        });
        assert.equal(called.isError, false, JSON.stringify(called));
        assert.match(called.content[0].text, /→ 3/);
        const tabs = await mcp.call("tools/call", { name: "browser_tabs", arguments: {} });
        assert.match(tabs.content[0].text, /127\.0\.0\.1/);
        const context = await mcp.call("tools/call", {
          name: "browser_context",
          arguments: { request: "127.0.0.1" },
        });
        assert.equal(context.isError, false, JSON.stringify(context));
        assert.match(context.content[0].text, /openTabs[\s\S]*127\.0\.0\.1/);
        assert.match(context.content[0].text, /topSites/);
      } finally {
        mcp.close();
      }
    });

    await t.test(
      "media: images are saved to the workspace and uploaded through a drop zone",
      async () => {
        const { stdout } = await run(
          process.execPath,
          [
            cli,
            "repl",
            "--session",
            "media",
            `const p = await browser.openTab(${JSON.stringify(siteUrl + "media")});
            const saved = await p.saveMedia("#photo");
            const fromUrl = await p.saveMedia(${JSON.stringify(siteUrl + "media/photo.png")}, { name: "again.png" });
            await p.upload("#drop", [saved[0].saved, ${JSON.stringify(siteUrl + "media/photo.png")}]);
            const picked = await p.evaluate(() => [...document.querySelector("input[type=file]").files].map((f) => f.size));
            console.log("RESULT " + JSON.stringify({ saved: saved[0].saved, mime: saved[0].mime, again: fromUrl[0].saved, picked }))`,
          ],
          { env },
        );
        assert.match(stdout, /RESULT /, stdout);
        const result = JSON.parse(/RESULT (.*)/.exec(stdout)[1]);
        assert.equal(result.saved, "media/photo.png");
        assert.equal(result.mime, "image/png");
        assert.equal(result.again, "media/again.png");
        const size = Buffer.from(PNG, "base64").length;
        assert.deepEqual(result.picked, [size, size]);
      },
    );

    await t.test("browser code reaches mapped site APIs through siteMapper", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "site-mapper",
          `const sites = await siteMapper.sites();
            const missing = await siteMapper.call("nope.example", "x").then(() => "called", (e) => String(e.message));
            console.log("RESULT " + JSON.stringify({ sites, missing }))`,
        ],
        { env },
      );
      assert.match(stdout, /RESULT /, stdout);
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)[1]);
      // Nothing was mapped by hand: the fixture's APIs were learned while the earlier steps
      // used them (the learned-lines case opens the same fixture as localhost, a fresh site).
      const expectedSites = [
        new URL(siteUrl).host,
        new URL(siteUrl.replace("127.0.0.1", "localhost")).host,
      ].sort();
      assert.deepEqual(result.sites.map((site) => site.site).sort(), expectedSites);
      for (const site of result.sites) assert.ok(site.operations > 0, JSON.stringify(site));
      assert.match(result.missing, /not mapped/);
    });

    await t.test(
      "readiness, cookies, the network store and the scheduler answer from one cell",
      async () => {
        const origin = new URL(siteUrl).origin;
        const { stdout } = await run(
          process.execPath,
          [
            cli,
            "repl",
            "--session",
            "phase2",
            `(async () => {
  await browser.openTab(${JSON.stringify(siteUrl)}, {newTab: true});
  const ready = await page.waitReady({timeoutMs: 8000});
  await browser.cookies.set({domain: '127.0.0.1', name: 'bk_phase2', value: '1', path: '/'});
  const listed = await browser.cookies.list({domain: '127.0.0.1'});
  const cleared = await browser.cookies.clear({domain: '127.0.0.1'});
  const network = await browser.network.list({origin: ${JSON.stringify(origin)}, limit: 5});
  const origins = await browser.network.origins();
  const scheduler = await browser.scheduler();
  const result = {
    ready,
    listed: {count: listed.count, valuesHidden: listed.valuesHidden},
    cleared: {cleared: cleared.cleared},
    network: {count: network.count, entries: network.entries.map((entry) => ({method: entry.method, status: entry.status, url: entry.url}))},
    origins: {count: origins.origins.length},
    scheduler: {write: scheduler.write},
  };
  console.log('RESULT ' + JSON.stringify(result));
  return 'done';
})()`,
          ],
          { env },
        );
        const result = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? "null");
        assert.ok(result, stdout);
        assert.ok(
          ["ready", "empty"].includes(result.ready.state),
          `a loaded fixture page is not loading or broken: ${JSON.stringify(result.ready)}`,
        );
        assert.ok(Array.isArray(result.ready.evidence) && result.ready.evidence.length > 0);
        assert.ok(result.listed.count >= 1, "the cookie just set is listed");
        assert.equal(result.listed.valuesHidden, true, "values are hidden unless asked");
        assert.ok(result.cleared.cleared >= 1);
        assert.ok(result.network.count >= 1, "the page's own requests are in the host store");
        assert.ok(result.origins.count >= 1);
        assert.equal(typeof result.scheduler.write.busy, "boolean");
      },
    );

    await t.test("named sessions own a tab each and clean up after themselves", async () => {
      const first = JSON.parse(
        (
          await run(
            process.execPath,
            [cli, "sessions", "create", "phase2-a", "--url", siteUrl, "--json"],
            { env },
          )
        ).stdout,
      );
      const second = JSON.parse(
        (
          await run(
            process.execPath,
            [cli, "sessions", "create", "phase2-b", "--url", siteUrl, "--json"],
            { env },
          )
        ).stdout,
      );
      assert.equal(first.name, "phase2-a");
      assert.ok(first.tabs.length >= 1, JSON.stringify(first));
      assert.ok(second.tabs.length >= 1, JSON.stringify(second));
      assert.notDeepEqual(first.tabs, second.tabs, "each session has its own tab");

      const info = JSON.parse(
        (await run(process.execPath, [cli, "sessions", "info", "phase2-a", "--json"], { env }))
          .stdout,
      );
      assert.deepEqual(info.tabs, first.tabs);
      const listed = JSON.parse(
        (await run(process.execPath, [cli, "sessions", "list", "--json"], { env })).stdout,
      );
      assert.ok(listed.sessions.some((session) => session.name === "phase2-a"));
      assert.ok(listed.sessions.some((session) => session.name === "phase2-b"));

      const cleaned = JSON.parse(
        (await run(process.execPath, [cli, "sessions", "cleanup", "phase2-a", "--json"], { env }))
          .stdout,
      );
      assert.ok(cleaned.closed >= 1, JSON.stringify(cleaned));
      await run(process.execPath, [cli, "sessions", "delete", "phase2-b", "--json"], { env });
    });

    await t.test("check reports typed readiness", async () => {
      const { stdout } = await run(process.execPath, [cli, "check", siteUrl, "--ready", "--json"], {
        env,
        cwd: home,
      });
      const report = JSON.parse(stdout);
      const result = report.results?.[0];
      assert.ok(result, stdout);
      assert.ok(result.readiness, JSON.stringify(result));
      assert.ok(["ready", "empty"].includes(result.readiness.state));
      assert.ok(result.readiness.evidence.length > 0);
    });

    await t.test("the browser surface reads, searches, collects and emulates", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "phase3",
          `(async () => {
  await browser.openTab(${JSON.stringify(siteUrl)}, {newTab: true});
  const steps = {};
  const attempt = async (name, fn) => { try { steps[name] = await fn(); } catch (error) { steps[name] = {error: String((error && error.message) || error)}; } };
  await attempt('html', () => page.html({stripScripts: true}));
  await attempt('state', () => page.state());
  await attempt('summary', () => page.summary());
  await attempt('find', () => page.find('Shop'));
  await attempt('styles', () => page.styles('h1'));
  await attempt('frames', () => page.diagnoseFrames());
  await attempt('extract', () => page.extract({script: 'async (p) => ({title: await p.title()})'}));
  await attempt('collect', () => page.collect({row: 'h1, button', fields: {text: ''}}));
  await attempt('settle', () => page.settle({quietMs: 200, timeoutMs: 3000}));
  await attempt('cpu', () => page.emulateCPU(2));
  await attempt('viewport', () => page.emulateViewport({width: 900, height: 700}));
  await attempt('abort', () => page.abort(['*doubleclick*']));
  await attempt('perf', () => page.performance());
  await attempt('animations', () => page.animations());
  await attempt('windows', () => browser.windows.list());
  await attempt('zoom', () => browser.setZoom(1.2));
  await attempt('tiles', () => page.iconTiles({max: 2}));
  console.log('RESULT ' + JSON.stringify(steps));
  return 'done';
})()`,
        ],
        { env },
      );
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? "null");
      assert.ok(result, stdout);
      for (const [name, value] of Object.entries(result))
        assert.equal(value.error, undefined, `${name} failed: ${value.error}`);
      assert.equal(result.html.html.includes("Shop"), true);
      assert.equal(result.html.html.includes("<script"), false, "scripts are stripped by default");
      assert.equal(typeof result.state, "string", "page.state() is the numbered observation text");
      assert.equal(result.summary.title, "Shop");
      assert.ok(result.summary.headings.length >= 1);
      assert.ok(result.find.count >= 1, "page search finds the heading");
      assert.ok(result.styles.styles.display, "h1 has a computed display");
      assert.ok(result.frames.count >= 1);
      assert.equal(result.extract.ok, true);
      assert.equal(result.extract.data.title, "Shop");
      assert.ok(result.collect.count >= 1, "collect reads rows");
      assert.equal(typeof result.settle.settled, "boolean");
      assert.ok(["quiet", "cap"].includes(result.settle.why), JSON.stringify(result.settle));
      assert.equal(typeof result.perf.metrics.TaskDuration, "number");
      assert.equal(Array.isArray(result.animations.animations), true);
      assert.ok(result.windows.windows.length >= 1);
    });

    await t.test("auto screenshots, diffs and saved HTML respond to the repl flags", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "phase3b",
          "--screenshot",
          "--settle",
          "300",
          "--full",
          `page = await browser.openTab(${JSON.stringify(siteUrl + "catalog")});
            await page.locator("#q").fill("alpha");
            await page.locator("#q").fill("beta");
            const auto = page.autoState();
            const saved = await page.saveHtml("snapshot.html");
            console.log("RESULT " + JSON.stringify({ auto, saved }))`,
        ],
        { env },
      );
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? "null");
      assert.ok(result, stdout);
      assert.equal(result.auto.on, true);
      assert.ok(result.auto.shots.length >= 2, JSON.stringify(result.auto));
      assert.ok(result.auto.shots.every((shot) => typeof shot.name === "string"));
      assert.ok(
        result.auto.shots.some((shot) => shot.diff && shot.diff.changedPixels > 0),
        JSON.stringify(result.auto),
      );
      assert.equal(result.saved.saved, "snapshot.html");
      const directories = await readdir(join(home, "workspaces"));
      const file = directories
        .map((directory) => join(home, "workspaces", directory, "snapshot.html"))
        .find((candidate) => existsSync(candidate));
      assert.ok(file, "saved HTML is a workspace file");
      const html = await readFile(file, "utf8");
      assert.match(html, /Catalog/);
    });

    await t.test("no-screenshot and no-diff switch the automatic work off", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "phase3b-off",
          "--screenshot",
          "--no-screenshot",
          "--no-diff",
          `page = await browser.openTab(${JSON.stringify(siteUrl)}); await page.getByRole("button", { name: "Buy" }).click(); console.log("RESULT " + JSON.stringify(page.autoState()))`,
        ],
        { env },
      );
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? "null");
      assert.ok(result, stdout);
      assert.equal(result.screenshots, false);
      assert.equal(result.diff, false);
      assert.equal(result.shots.length, 0);
    });

    await t.test("windows and zoom answer from the CLI", async () => {
      const listed = JSON.parse(
        (await run(process.execPath, [cli, "windows", "list", "--json"], { env })).stdout,
      );
      assert.ok(listed.windows.length >= 1, JSON.stringify(listed));
      const zoom = JSON.parse(
        (await run(process.execPath, [cli, "zoom", "1.2", "--json"], { env })).stdout,
      );
      assert.equal(zoom.factor, 1.2);
      const reset = JSON.parse(
        (await run(process.execPath, [cli, "zoom", "reset", "--json"], { env })).stdout,
      );
      assert.equal(reset.factor, 1);
    });

    await t.test("a performance trace is saved as an artifact", async () => {
      // The ticker page keeps working while it is traced, so Chrome always has events to
      // report; an idle page on a fast runner can legitimately collect none.
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "record",
          "trace",
          siteUrl + "ticker",
          "--seconds",
          "1",
          "--out",
          "traces/e2e.json",
          "--json",
        ],
        { env },
      );
      const result = JSON.parse(stdout);
      assert.equal(result.saved, "traces/e2e.json");
      assert.ok(result.events > 0, JSON.stringify(result));
      const directories = await readdir(join(home, "workspaces"));
      const path = directories
        .map((directory) => join(home, "workspaces", directory, "traces", "e2e.json"))
        .find((candidate) => existsSync(candidate));
      assert.ok(path, "trace artifact is in a session workspace");
      const trace = JSON.parse(await readFile(path, "utf8"));
      assert.ok(Array.isArray(trace.traceEvents));
    });

    await t.test("recording without an encoder fails with install instructions", async () => {
      const failure = await run(
        process.execPath,
        [
          cli,
          "record",
          "gif",
          siteUrl,
          "--seconds",
          "2",
          "--fps",
          "2",
          "--out",
          join(home, "phase3b.gif"),
        ],
        { env: { ...env, FFMPEG_PATH: "no-such-ffmpeg-binary" } },
      ).then(
        () => undefined,
        (error) => error,
      );
      assert.ok(failure, "the command fails without an encoder");
      const message = String(failure.stdout ?? "") + String(failure.stderr ?? "");
      assert.match(message, /ENCODER_MISSING|ffmpeg/i, message);
    });

    await t.test("a saved workflow runs its browser steps from the CLI", async () => {
      const file = join(home, "read-shop.workflow.json");
      await writeFile(
        file,
        JSON.stringify(
          {
            name: "read-shop",
            inputs: { url: { required: true } },
            steps: [
              { id: "open", do: "goto", with: { url: "{{inputs.url}}" } },
              { id: "page", do: "read", with: { max: 2000 } },
              { do: "assert", with: { value: "{{steps.open.url}}", contains: "127.0.0.1" } },
            ],
          },
          null,
          2,
        ),
      );
      await run(process.execPath, [cli, "workflow", "save", file], { env });
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "workflow",
          "run",
          "read-shop",
          "--inputs",
          JSON.stringify({ url: siteUrl }),
          "--json",
        ],
        { env },
      );
      const result = JSON.parse(stdout);
      assert.equal(result.status, "completed", stdout);
      assert.equal(result.steps[0].status, "completed");
      assert.equal(result.steps[1].status, "completed");
      assert.equal(typeof result.steps[1].result, "object");
      const runs = await run(process.execPath, [cli, "workflow", "runs", "read-shop", "--json"], {
        env,
      });
      assert.equal(JSON.parse(runs.stdout).length, 1);
    });

    await t.test("a saved boost applies on every visit until it is removed", async () => {
      const repl = (code) =>
        run(process.execPath, [cli, "repl", "--session", "boosts", code], { env });
      const color = `(await browser.openTab(${JSON.stringify(siteUrl)}, { new: true })).evaluate(() => getComputedStyle(document.querySelector("h1")).color)`;
      const saved = await repl(
        `const boost = await browser.boosts.save({ name: "Red headings", sites: [{ type: "domain", value: "127.0.0.1" }], css: "h1 { color: rgb(200, 0, 0) !important }" });
          await new Promise((done) => setTimeout(done, 500));
          console.log("RESULT " + JSON.stringify({ id: boost.id, color: await ${color}, listed: (await browser.boosts.list()).length }))`,
      );
      assert.match(saved.stdout, /RESULT /, saved.stdout);
      const first = JSON.parse(/RESULT (.*)/.exec(saved.stdout)[1]);
      assert.equal(first.color, "rgb(200, 0, 0)");
      assert.equal(first.listed, 1);
      const removed = await repl(
        `await browser.boosts.remove(${JSON.stringify(first.id)});
          console.log("RESULT " + JSON.stringify({ color: await ${color}, listed: (await browser.boosts.list()).length }))`,
      );
      assert.match(removed.stdout, /RESULT /, removed.stdout);
      const after = JSON.parse(/RESULT (.*)/.exec(removed.stdout)[1]);
      assert.notEqual(after.color, "rgb(200, 0, 0)");
      assert.equal(after.listed, 0);
    });

    await t.test("site skills saved by one agent are offered to another", async () => {
      await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "one",
          `await skills.save({name: 'shop-buy', domains: ['127.0.0.1'], description: 'Buys the item', code: "var shop = {title: () => page.evaluate(() => document.title)}"})`,
        ],
        { env },
      );
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "two",
          `page = await browser.openTab(${JSON.stringify(siteUrl)}); await bu.state()`,
        ],
        { env },
      );
      assert.match(stdout, /Site skills .*shop-buy/);
    });

    await t.test("demonstrations record a flow and generate a replayable skill", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "demo",
          `page = await browser.openTab(${JSON.stringify(siteUrl + "catalog")});
            const demo = await page.recordDemonstration();
            await page.locator("#q").fill("Alpha");
            await page.getByRole("button", { name: "Add" }).click();
            const recorded = await demo.stop();
            console.log("RESULT " + JSON.stringify({ steps: recorded.steps.length, kinds: recorded.steps.map((step) => step.kind), code: recorded.code.includes(".fill(") && recorded.code.includes(".click("), skill: recorded.skill.code.includes("async function"), inputs: recorded.inputs.map((input) => input.name), parameterized: recorded.code.includes(".fill(inputs."), skillInputs: Object.keys(recorded.skill.inputs.properties) }))`,
        ],
        { env },
      );
      assert.match(stdout, /RESULT /, stdout);
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)[1]);
      assert.ok(result.steps >= 2, JSON.stringify(result));
      assert.ok(result.kinds.includes("fill"), JSON.stringify(result));
      assert.ok(result.kinds.includes("click"), JSON.stringify(result));
      assert.equal(result.code, true);
      assert.equal(result.skill, true);
      assert.deepEqual(result.inputs, ["q"], JSON.stringify(result));
      assert.equal(result.parameterized, true, JSON.stringify(result));
      assert.deepEqual(result.skillInputs, ["q"], JSON.stringify(result));
    });

    // Waits use timers, not animation frames: macOS gives a background tab no frames, so a
    // requestAnimationFrame wait hung there.
    await t.test("screenshot diff finds a visual change and writes a diff PNG", async () => {
      const { stdout } = await run(
        process.execPath,
        [
          cli,
          "repl",
          "--session",
          "diff",
          `page = await browser.openTab(${JSON.stringify(siteUrl + "catalog")});
            await page.waitForSelector("#q");
            await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
            await page.evaluate(() => { [...document.documentElement.children].find((n) => n.style.zIndex === "2147483647" && n.style.contain === "strict")?.remove(); document.documentElement.style.background = "#fff"; document.body.style.background = "#fff"; });
            await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
            const before = await page.screenshot();
            const same = await page.diffScreenshot(before);
            await page.evaluate(() => { document.body.style.background = "#123456"; });
            const changed = await page.diffScreenshot(before, { path: "diff.png" });
            console.log("RESULT " + JSON.stringify({ sameRatio: same.changedRatio, changed: changed.matches, pixels: changed.changedPixels, path: changed.path }))`,
        ],
        { env },
      ).catch((error) => {
        console.log(error.stdout);
        throw error;
      });
      assert.match(stdout, /RESULT /, stdout);
      const result = JSON.parse(/RESULT (.*)/.exec(stdout)[1]);
      // The same page captured twice is identical apart from rendering noise (a caret, a
      // scrollbar, a font settling): allow a few percent before calling it a change.
      assert.ok(result.sameRatio < 0.03, JSON.stringify(result));
      assert.equal(result.changed, false, JSON.stringify(result));
      assert.ok(result.pixels > 100000, JSON.stringify(result));
      assert.equal(result.path, "diff.png");
    });

    await t.test("blocked sites stay out of reach for the agent", async () => {
      await writeFile(join(home, "site-rules.json"), JSON.stringify({ blocked: ["localhost"] }));
      const blockedUrl = siteUrl.replace("127.0.0.1", "localhost");
      try {
        const { stdout } = await run(
          process.execPath,
          [
            cli,
            "repl",
            "--session",
            "blocked",
            `const out = {};
              try { await browser.openTab(${JSON.stringify(blockedUrl)}); out.open = "opened"; } catch (e) { out.open = e.message.slice(0, 30); }
              try { await browser.fetch(${JSON.stringify(blockedUrl + "api/items")}); out.fetch = "fetched"; } catch (e) { out.fetch = e.message.slice(0, 30); }
              page = await browser.openTab(${JSON.stringify(siteUrl)});
              await page.evaluate((href) => { const a = document.createElement("a"); a.href = href; a.id = "away"; a.textContent = "away"; document.body.append(a); }, ${JSON.stringify(blockedUrl)});
              await page.locator("#away").click().catch(() => {});
              await new Promise((r) => setTimeout(r, 1500));
              out.after = await page.evaluate(() => location.hostname + " " + document.title).catch((e) => "error " + e.message.slice(0, 30));
              console.log("RESULT " + JSON.stringify(out))`,
          ],
          { env },
        ).catch((error) => {
          console.log(error.stdout, error.stderr);
          throw error;
        });
        const out = JSON.parse(/RESULT (.*)/.exec(stdout)[1]);
        assert.match(out.open, /SITE_BLOCKED/, stdout);
        assert.match(out.fetch, /SITE_BLOCKED/, stdout);
        assert.ok(!/Shop/.test(out.after) || !out.after.startsWith("localhost"), stdout);
      } finally {
        await rm(join(home, "site-rules.json"), { force: true });
      }
    });
  },
);
