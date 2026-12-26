/* global AbortSignal */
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

test("browser_code advertises a bounded timeoutMs and clamps the cell deadline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-external-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const browser = {
    execute: async (_chatId, _toolCallId, input) => {
      calls.push(input);
      return JSON.stringify({ value: 1, steps: [], opened: [] });
    },
  };
  const deps = { browser, dataDirectory: dir };
  const definition = externalToolDefinitions().find((tool) => tool.name === "browser_code");
  const timeout = definition.inputSchema.properties.timeoutMs;
  assert.equal(timeout.type, "integer");
  assert.equal(timeout.minimum, 1000);
  assert.equal(timeout.maximum, 600000);
  assert.match(timeout.description, /60000/);

  await callExternalTool(deps, "browser_code", "s", { code: "1" });
  assert.equal(calls.at(-1).codeCell.timeoutMs, 60_000);
  await callExternalTool(deps, "browser_code", "s", { code: "1", timeoutMs: 600_000 });
  assert.equal(calls.at(-1).codeCell.timeoutMs, 600_000);
  await callExternalTool(deps, "browser_code", "s", { code: "1", timeoutMs: 50 });
  assert.equal(calls.at(-1).codeCell.timeoutMs, 1_000);
  await callExternalTool(deps, "browser_code", "s", { code: "1", timeoutMs: 999_999 });
  assert.equal(calls.at(-1).codeCell.timeoutMs, 600_000);
});

test("a browser_code timeout names the MCP timeoutMs used and how to raise it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-external-hint-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = {
    execute: async () =>
      JSON.stringify({
        error: "TIMEOUT: browser code exceeded its deadline (last stage: evaluating)",
        steps: [],
        opened: [],
      }),
  };
  const result = await callExternalTool({ browser, dataDirectory: dir }, "browser_code", "s", {
    code: "1",
    timeoutMs: 120_000,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timeoutMs=120000/);
  assert.match(result.content[0].text, /pass a larger timeoutMs/);
});

test("a cell finishing aborts its in-flight MCP host call and a cancelled call never starts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-external-mcp-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let hostSignal;
  const bridge = {
    list(signal) {
      hostSignal = signal;
      return new Promise(() => {});
    },
    call() {
      throw new Error("not called");
    },
  };
  const browser = {
    execute: async (_chatId, _toolCallId, input) => {
      const pending = input.codeCell.onCall({ mcp: { list: true } });
      void pending.catch(() => undefined);
      return JSON.stringify({ value: 1, steps: [], opened: [] });
    },
  };
  const result = await callExternalTool(
    { browser, dataDirectory: dir, mcpBridge: bridge },
    "browser_code",
    "s",
    { code: "await mcp.list()" },
  );
  assert.equal(result.isError, false);
  assert.ok(hostSignal instanceof AbortSignal);
  assert.equal(hostSignal.aborted, true, "the cell end cancels the in-flight MCP call");

  let ran = false;
  const cancelled = await callExternalTool(
    {
      browser: {
        execute: async () => {
          ran = true;
          return "{}";
        },
      },
      dataDirectory: dir,
    },
    "browser_code",
    "s",
    { code: "1" },
    AbortSignal.abort(),
  );
  assert.equal(ran, false);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /MCP_REQUEST_CANCELLED/);
});
