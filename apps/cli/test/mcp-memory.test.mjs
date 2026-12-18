// graft mcp --memory: only read-only lookups over tabs, history, bookmarks, downloads, top sites
// and saved sites; nothing that opens, clicks, types or runs page code.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { grantLocalRead } from "@graft/location";
import { MEMORY_TOOLS, memoryCall, memoryCode } from "../dist/mcp-memory.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function listTools(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "mcp", ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(tmpdir(), "graft-memory-mcp-" + process.pid),
        SITE_TO_API_HOME: join(tmpdir(), "graft-memory-mcp-sites-" + process.pid),
      },
    });
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      child.kill();
      resolve(JSON.parse(buffer.slice(0, index)).result.tools);
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
}

test("graft mcp --memory lists only the read-only memory tools", async () => {
  const tools = await listTools(["--memory"]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["memory_lookup", "memory_top", "memory_saved_sites"],
  );
  for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, true);
});

test("--surface memory is the same surface", async () => {
  const tools = await listTools(["--surface", "memory"]);
  assert.equal(tools.length, MEMORY_TOOLS.length);
});

test("--tools data is the canonical browser data / history surface", async () => {
  const tools = await listTools(["--tools", "data"]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["memory_lookup", "memory_top", "memory_saved_sites"],
  );
});

test("page and mutation tools are refused without touching the browser", async () => {
  let ran = false;
  for (const name of ["browser_code", "browser_action", "graft_run", "site__x__delete"]) {
    const result = await memoryCall(name, { code: "1" }, async () => (ran = true));
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /read-only/);
  }
  assert.equal(ran, false);
});

test("lookup arguments are JSON data in a fixed cell, never code", () => {
  const code = memoryCode("memory_lookup", {
    query: "x'); browser.tabs.close(1); ('",
    sources: ["history"],
    code: "evil()",
  });
  assert.equal(
    code,
    `return await browser.context("x'); browser.tabs.close(1); ('", {"sources":["history"]});`,
  );
  assert.equal(
    memoryCode("memory_top", { by: "site", days: 7 }),
    'return await browser.history.top({"by":"site","days":7});',
  );
});

test("memory_lookup defaults to every source the caller is granted", async (t) => {
  // Deny by default: the caller needs a grant per source operation (graft permissions).
  const dataDir = await mkdtemp(join(tmpdir(), "graft-memory-grants-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const operation of [
    "tabs.list",
    "history.search",
    "bookmarks.search",
    "downloads.list",
    "topSites.list",
  ])
    await grantLocalRead({ user: "tester", operation }, dataDir);
  let cell;
  await memoryCall("memory_lookup", { query: "rust" }, async (code) => (cell = code), {
    user: "tester",
    dataDir,
  });
  assert.equal(
    cell,
    'return await browser.context("rust", {"sources":["tabs","history","bookmarks","downloads","topSites"]});',
  );
});
