import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { toolResultJson } from "../dist/tools.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
test("the MCP server lists its tools without a running Graft", async () => {
  const replies = await mcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ]);
  assert.equal(replies[0].result.serverInfo.name, "graft");
  assert.deepEqual(
    replies[1].result.tools.map((tool) => tool.name),
    [
      "graft_routine",
      "catalog_search",
      "browser_action",
      "send_feedback",
      "graft_requests",
      "graft_status",
      "graft_timeline",
      "graft_remote_readiness",
      "graft_remote_carryover",
      "graft_patch_export",
      "graft_connections",
    ],
  );
});

test("MCP status identifies a missing endpoint without assuming script permission", async () => {
  const [reply] = await mcp([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "graft_status", arguments: {} },
    },
  ]);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), {
    browserAccess: "endpoint_required",
    userScripts: null,
  });
});

test("the CLI says plainly when Graft is not running", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-cli-"));
  try {
    const { code, stderr } = await runCli(["status"], { GRAFT_DATA_DIR: home });
    assert.equal(code, 1);
    assert.match(stderr, /Graft is not running/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("tool --json carries the cell value and screenshot paths", async () => {
  const text = await toolResultJson(
    { name: "browser_code", session: "cli" },
    {
      isError: false,
      value: { page: 2, saved: "/tmp/form-step-2.png" },
      screenshots: ["/tmp/form-step-1.png", "/tmp/form-step-2.png"],
    },
    [{ type: "text", text: "value: {page:2}" }],
  );
  const body = JSON.parse(text);
  assert.equal(body.tool, "browser_code");
  assert.equal(body.session, "cli");
  assert.equal(body.isError, false);
  assert.equal(body.value.page, 2);
  assert.deepEqual(body.screenshots, ["/tmp/form-step-1.png", "/tmp/form-step-2.png"]);
  assert.equal(body.content[0].text, "value: {page:2}");
});

test("--json prints errors as JSON on stdout, not plain text on stderr", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-cli-json-"));
  try {
    const { code, stdout, stderr } = await runCli(["status", "--json"], { GRAFT_DATA_DIR: home });
    assert.equal(code, 1);
    assert.equal(stderr, "");
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.browserAccess, "endpoint_required");
    assert.match(parsed.error.message, /Graft is not running/);
    assert.equal(typeof parsed.error.kind, "string");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function mcp(messages) {
  return new Promise((resolve, reject) => {
    // An empty data folder, so a Graft running on this machine does not add its tools.
    const child = spawn(process.execPath, [cli, "mcp", "--surface", "full"], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(tmpdir(), "graft-cli-mcp-" + process.pid),
        SITE_TO_API_HOME: join(tmpdir(), "graft-cli-mcp-sites-" + process.pid),
      },
    });
    let buffer = "";
    const replies = [];
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        replies.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
        if (replies.length === messages.length) {
          child.kill();
          resolve(replies);
        }
      }
    });
    child.on("error", reject);
    for (const message of messages) child.stdin.write(JSON.stringify(message) + "\n");
  });
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("close", (code) => resolve({ code, stderr, stdout }));
  });
}
