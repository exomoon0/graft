import assert from "node:assert/strict";
import test from "node:test";
import { graftCommands } from "../dist/commands.js";
import { formatBrowser } from "../dist/browsers.js";

test("graft browsers is a command, and tool documents --browser", () => {
  const commands = graftCommands({});
  assert.ok(commands.some((command) => command.name === "browsers"));
  assert.match(commands.find((command) => command.name === "tool").help, /--browser name/);
});

test("a browser line shows its short id, name, tabs and sites", () => {
  const line = formatBrowser({
    clientInstanceId: "7c2f4b1e-0d5a-4e8b-9a61-3f2b8c9d0e14",
    name: "eval",
    tabs: 3,
    sites: ["github.com", "news.ycombinator.com"],
  });
  assert.match(line, /^7c2f4b1e {2}eval\s+3 tabs {2}github\.com, news\.ycombinator\.com$/);
});

test("--browser pins every cell a command runs (boosts, map, cookies, record) to that profile", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "graft-pin-"));
  const was = process.env.GRAFT_DATA_DIR;
  process.env.GRAFT_DATA_DIR = dir;
  try {
    const { DaemonHost } = await import("../dist/host.js");
    const sent = [];
    const host = new DaemonHost();
    const recordingId = "11111111-aaaa-4111-8111-111111111111";
    host.connect = async () => ({
      browsers: async () => ({
        browsers: [
          { clientInstanceId: recordingId, name: "recording" },
          { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "eval" },
        ],
      }),
      browserRun: async (request) => (sent.push(request), { value: 1 }),
    });
    await host.runInBrowser("1");
    host.pinBrowser("recording");
    await host.runInBrowser("2", { session: "browserkit-cli" });
    await assert.rejects(() => host.runInBrowser("3", { browser: "eval" }), /BROWSER_UNAVAILABLE/);
    await host.runInBrowser("4", { browser: recordingId });
    assert.deepEqual(
      sent.map(({ browser, browserId }) => [browser, browserId]),
      [
        [undefined, undefined],
        ["recording", recordingId],
        ["recording", recordingId],
      ],
    );
    assert.equal(host.browser, "recording");
  } finally {
    if (was === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = was;
    await rm(dir, { recursive: true, force: true });
  }
});

test("boosts, map, cookies and record document --browser", () => {
  const commands = graftCommands({});
  for (const name of ["boosts", "map", "cookies", "record"]) {
    const command = commands.find((item) => item.name === name);
    assert.ok(command, name);
    assert.match(command.help, /--browser/, name);
  }
});
