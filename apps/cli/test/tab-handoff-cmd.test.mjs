// `graft handoff`: help states the args and the zero-config tunnel setup, the command is
// registered, and each verb sends the expected core.handoff body to the daemon.
import assert from "node:assert/strict";
import test from "node:test";
import { graftCommands } from "../dist/commands.js";
import { HANDOFF_HELP, tabHandoffCommand } from "../dist/tab-handoff-cmd.js";

test("graft handoff is a registered command with the full help", () => {
  const commands = graftCommands({});
  const command = commands.find((item) => item.name === "handoff");
  assert.ok(command, "handoff command registered");
  assert.match(command.help, /Usage: graft handoff <tabId>/);
  assert.match(command.help, /--ttl <seconds>/);
  assert.match(command.help, /--bind <addr>/);
  assert.match(command.help, /--browser <id-prefix>/);
  assert.match(command.help, /Hand Back/);
});

test("help states the tunnel needs no account and downloads are verified", () => {
  assert.match(HANDOFF_HELP, /needs no account, login or config file/);
  assert.match(HANDOFF_HELP, /downloads the official release\s+binary/);
  assert.match(HANDOFF_HELP, /verifies its SHA-256/);
  assert.match(HANDOFF_HELP, /share it like a password/);
  assert.match(HANDOFF_HELP, /127\.0\.0\.1.*default|Loopback \(127\.0\.0\.1\) is the default/);
});

test("start sends tab, ttl, bind, browser and tunnel; list and stop follow", async () => {
  const sent = [];
  const host = {
    connect: async () => ({
      handoff: async (body) => (
        sent.push(body),
        body.handoff === "start"
          ? { id: "abc", url: "http://127.0.0.1:1/handoff/t", expiresAt: 42 }
          : body.handoff === "list"
            ? []
            : { id: body.id, stopped: true }
      ),
    }),
  };
  const command = tabHandoffCommand(host);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  try {
    assert.equal(
      await command.run({
        positional: ["7"],
        flags: { ttl: "300", bind: "192.168.1.20", browser: "abc123", tunnel: true },
      }),
      0,
    );
    assert.deepEqual(sent[0], {
      handoff: "start",
      tabId: 7,
      ttlSeconds: 300,
      bind: "192.168.1.20",
      browser: "abc123",
      tunnel: true,
    });
    assert.match(out.join(""), /handoff\/t/);
    assert.equal(await command.run({ positional: ["list"], flags: {} }), 0);
    assert.deepEqual(sent[1], { handoff: "list" });
    assert.equal(await command.run({ positional: ["stop", "abc"], flags: {} }), 0);
    assert.deepEqual(sent[2], { handoff: "stop", id: "abc" });
    assert.equal(
      await command.run({ positional: ["nope"], flags: {} }),
      2,
      "a bad tab id is a usage error",
    );
  } finally {
    process.stdout.write = write;
  }
});
