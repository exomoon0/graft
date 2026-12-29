// graft watchers history: usage/help under the unified Watchers surface (and its automation
// alias), flag parsing before any daemon call, structured JSON and human output, empty history,
// and helpful unknown-watcher errors.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startFakeDaemon } from "./fake-daemon.mjs";
import { executionDeclaration } from "../dist/execution-location.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function graft(env, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test("watchers history is documented under watchers and automation", async () => {
  for (const name of ["watchers", "automation"]) {
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, name, "--help"], { env: process.env });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("close", (code) => resolve({ code, stdout }));
    });
    assert.equal(result.code, 0, name);
    assert.match(result.stdout, /graft watchers history <name\|watcherId>/);
    assert.match(result.stdout, /status, ok, url, headers, via, json \| text, mapped/);
    assert.match(result.stdout, /--wait/);
    assert.match(result.stdout, /--limit/);
    assert.match(result.stdout, /--since/);
    assert.match(result.stdout, /--until/);
    assert.match(result.stdout, /--json/);
    assert.match(result.stdout, /outcome \(fired\/unmet\/failed\)/);
  }
});

test("watchers history needs a watcher name before touching the daemon", async (t) => {
  const home = await tempDir(t, "graft-watchers-history-usage-");
  const result = await graft({ GRAFT_DATA_DIR: join(home, "data") }, ["watchers", "history"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Usage: graft watchers history <name\|watcherId>/);
});

function historyEntries() {
  return {
    watcher: { routineId: "r1", title: "Lamp price", name: "Lamp price", site: "shop.example" },
    kind: "entries",
    count: 1,
    entries: [
      {
        ts: 1700000000000,
        at: "2023-11-14T22:13:20.000Z",
        outcome: "fired",
        met: true,
        values: { price: 95 },
        summary: "Lamp",
        diff: { price: { before: 110, after: 95 } },
      },
    ],
  };
}

test("watchers history sends flags to the routine tool and prints entries or empty notes", async (t) => {
  const home = await tempDir(t, "graft-watchers-history-cli-");
  const data = join(home, "data");
  const entries = historyEntries();
  const daemon = await startFakeDaemon(data, {
    results: {
      "core.tool.call": (message) => {
        const args = message.arguments;
        if (args.name === "Missing") {
          return {
            kind: "core.tool.result",
            isError: true,
            content: [
              {
                type: "text",
                text: 'No watcher "Missing". Run `graft watchers list` to see watcher names and ids.',
              },
            ],
          };
        }
        if (args.name === "Empty") {
          return {
            kind: "core.tool.result",
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ...entries,
                  watcher: { ...entries.watcher, routineId: "r2", title: "Empty" },
                  count: 0,
                  entries: [],
                }),
              },
            ],
          };
        }
        return {
          kind: "core.tool.result",
          isError: false,
          content: [{ type: "text", text: JSON.stringify(entries) }],
        };
      },
    },
  });
  t.after(() => daemon.close());
  const env = { GRAFT_DATA_DIR: data, SITE_TO_API_HOME: join(home, "sites") };

  const json = await graft(env, [
    "watchers",
    "history",
    "Lamp price",
    "--limit",
    "5",
    "--since",
    "2026-12-01T00:00:00Z",
    "--until",
    "2026-12-02T00:00:00Z",
    "--field",
    "price",
    "--json",
  ]);
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.count, 1);
  assert.equal(parsed.entries[0].values.price, 95);
  const call = daemon.messages.find((message) => message.kind === "core.tool.call");
  assert.deepEqual(call.arguments, {
    action: "history",
    name: "Lamp price",
    limit: 5,
    since: "2026-12-01T00:00:00Z",
    until: "2026-12-02T00:00:00Z",
    field: "price",
  });
  assert.equal(call.tool, "routine");

  const human = await graft(env, ["automation", "history", "Lamp price"]);
  assert.equal(human.code, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /2023-11-14T22:13:20\.000Z · fired · price=95 · summary="Lamp"/);
  assert.match(human.stdout, /diff=/);

  const empty = await graft(env, ["watchers", "history", "Empty"]);
  assert.equal(empty.code, 0, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /No history yet for watcher "Empty" \(r2\)/);

  const missing = await graft(env, ["watchers", "history", "Missing"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout + missing.stderr, /No watcher "Missing".*graft watchers list/s);
});

test("watchers history keeps the selected-daemon execution declaration and full MCP schema", async () => {
  for (const name of ["watchers", "automation", "routine"])
    assert.deepEqual(executionDeclaration(name), {
      location: "selected-daemon",
      remote: "routes",
    });
  const reply = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "mcp", "--surface", "full"], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(tmpdir(), "graft-watchers-history-mcp-" + process.pid),
        SITE_TO_API_HOME: join(tmpdir(), "graft-watchers-history-sites-" + process.pid),
      },
    });
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      child.kill();
      resolve(JSON.parse(buffer.slice(0, index)));
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
  const tool = reply.result.tools.find((item) => item.name === "graft_routine");
  assert.ok(tool, "graft_routine stays on the full surface");
  assert.ok(tool.inputSchema.properties.action.enum.includes("history"));
  assert.ok(tool.inputSchema.properties.name);
  assert.ok(tool.inputSchema.properties.since);
  assert.ok(tool.inputSchema.properties.until);
  assert.ok(tool.inputSchema.properties.limit);
});

test("watchers run --wait requests and prints the check result", async (t) => {
  const data = await tempDir(t, "watch-wait-");
  const daemon = await startFakeDaemon(data, {
    results: {
      "core.tool.call": (message) => ({
        kind: "core.tool.result",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ...message.arguments, outcome: "unmet", value: { price: 84 } }),
          },
        ],
      }),
    },
  });
  t.after(() => daemon.close());
  const result = await graft({ GRAFT_DATA_DIR: data }, ["watchers", "run", "r1", "--wait"]);
  assert.deepEqual(JSON.parse(result.stdout), {
    action: "run",
    routineId: "r1",
    wait: true,
    outcome: "unmet",
    value: { price: 84 },
  });
});
