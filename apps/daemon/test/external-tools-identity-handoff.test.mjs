// The outside-tool surface: browser_identity and browser_handoff are advertised and callable
// without a shell, browser_tabs carries identity with empty tabs, and a bad handoff request is
// refused before any browser code runs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callExternalTool, externalToolDefinitions } from "../dist/external-tools.js";

test("browser_identity and browser_handoff are external tools and route through browser.code", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-external-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = externalToolDefinitions().map((tool) => tool.name);
  for (const name of [
    "browser_code",
    "browser_tabs",
    "browser_context",
    "browser_identity",
    "browser_handoff",
  ])
    assert.ok(names.includes(name), `${name} is listed`);
  const calls = [];
  const browser = {
    execute: async (_chatId, _toolCallId, input) => {
      calls.push(input);
      return JSON.stringify({
        value: {
          identity: { hostName: "graft-host", profileName: "oracle", clientInstanceId: "c1" },
        },
        steps: [],
        opened: [],
      });
    },
  };
  const deps = { browser, dataDirectory: dir };
  const run = (name, args = {}) => callExternalTool(deps, name, "session-1", args);

  await run("browser_identity");
  assert.match(calls.at(-1).codeCell.code, /browser\.identity\.connection\(\)/);

  await run("browser_tabs");
  assert.match(calls.at(-1).codeCell.code, /browser\.identity\.connection\(\)/);
  assert.match(calls.at(-1).codeCell.code, /browser\.tabs\(\)/);

  const before = calls.length;
  const started = await run("browser_handoff", {
    tabId: 7,
    bind: "127.0.0.1",
    publicUrl: "https://graft.example.test/p",
    ttlSeconds: 120,
  });
  assert.equal(started.isError, false);
  assert.match(calls.at(-1).codeCell.code, /browser\.handoff\(7, /);
  const options = JSON.parse(/browser\.handoff\(7, (\{.*\})\)/.exec(calls.at(-1).codeCell.code)[1]);
  assert.deepEqual(options, {
    bind: "127.0.0.1",
    publicUrl: "https://graft.example.test/p",
    ttlSeconds: 120,
  });

  const auth = await run("browser_handoff", {
    kind: "auth",
    site: "x.com",
    account: "@acct",
  });
  assert.equal(auth.isError, false);
  assert.match(
    calls.at(-1).codeCell.code,
    /browser\.handoff\(\{"kind":"auth","site":"x\.com","account":"@acct"\}\)/,
  );

  const invalid = await run("browser_handoff", { ttlSeconds: 60 });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /non-negative tabId/);
  const badKind = await run("browser_handoff", { kind: "other" });
  assert.equal(badKind.isError, true);
  assert.match(badKind.content[0].text, /kind must be auth/);
  assert.equal(calls.length, before + 2, "invalid handoffs never run browser code");
});
