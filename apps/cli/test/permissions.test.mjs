// `graft permissions grant|list|revoke` plus memory-surface enforcement: an allowed operation
// runs, an unallowed one never reaches the browser cell, a revoked/expired/wrong-user one is
// refused, and a grant's result cap clamps the call. Pure node with fake cells; the CLI runs
// against a temp GRAFT_DATA_DIR.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { memoryCall } from "../dist/mcp-memory.js";
import { checkLocalReadGrant, grantLocalRead, revokeLocalReadGrant } from "@graft/location";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-permissions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, dataDir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, GRAFT_DATA_DIR: dataDir },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** A fake cell runner that records the code it was given and answers like recall would. */
function fakeCell() {
  const calls = [];
  const run = async (code) => {
    calls.push(code);
    return { query: "", results: { tabs: [] } };
  };
  return { calls, run };
}

test("CLI: grant, list and revoke round-trip through the data dir, no daemon needed", async (t) => {
  const dir = await tempDir(t);
  const granted = await runCli(
    ["permissions", "grant", "history.search", "--user", "alice", "--max-results", "7", "--json"],
    dir,
  );
  assert.equal(granted.code, 0, granted.stderr);
  const grant = JSON.parse(granted.stdout.trim());
  assert.equal(grant.operation, "history.search");
  assert.equal(grant.user, "alice");
  assert.equal(grant.maxResults, 7);

  const listed = await runCli(["permissions", "list", "--user", "alice", "--json"], dir);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout.trim()).map((entry) => entry.id),
    [grant.id],
  );

  // A fresh process (the CLI above already exited) still sees it: persisted, restart-proof.
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "history.search" }, dir)).ok,
    true,
  );

  const revoked = await runCli(["permissions", "revoke", "history.search", "--user", "alice"], dir);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.match(revoked.stdout, /Revoked history\.search for alice/);
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "history.search" }, dir)).ok,
    false,
  );

  const revokedAgain = await runCli(
    ["permissions", "revoke", "history.search", "--user", "alice"],
    dir,
  );
  assert.equal(revokedAgain.code, 1);
  assert.match(revokedAgain.stdout, /No grant for history\.search for alice/);
});

test("CLI: an unknown operation or a bad number is refused with usage", async (t) => {
  const dir = await tempDir(t);
  const badOp = await runCli(["permissions", "grant", "bookmarks.create", "--user", "alice"], dir);
  assert.notEqual(badOp.code, 0);
  assert.match(badOp.stderr + badOp.stdout, /Usage: graft permissions grant/);
  const badNumber = await runCli(
    ["permissions", "grant", "tabs.list", "--user", "alice", "--ttl-seconds", "soon"],
    dir,
  );
  assert.notEqual(badNumber.code, 0);
  assert.match(badNumber.stderr + badNumber.stdout, /--ttl-seconds takes a whole number/);
});

test("memory_lookup without grants never runs the cell and names the grant to make", async (t) => {
  const dir = await tempDir(t);
  const { calls, run } = fakeCell();
  const result = await memoryCall("memory_lookup", { query: "rust", sources: ["history"] }, run, {
    user: "alice",
    dataDir: dir,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /PERMISSION_NEEDED: history\.search for user "alice"/);
  assert.match(result.content[0].text, /graft permissions grant history\.search --user alice/);
  assert.deepEqual(calls, [], "no browser cell ran");
});

test("memory_lookup runs only granted sources and names the rest in missing", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "tabs.list" }, dir);
  const { calls, run } = fakeCell();
  const result = await memoryCall(
    "memory_lookup",
    { query: "rust", sources: ["tabs", "history", "downloads"] },
    run,
    { user: "alice", dataDir: dir },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0], /"sources":\["tabs"\]/, "only the granted source is in the cell");
  assert.deepEqual(
    result.missing.map((entry) => entry.source),
    ["history", "downloads"],
  );
  assert.match(result.missing[0].hint, /graft permissions grant history\.search --user alice/);
});

test("denied sources are named in missing inside an MCP content-shaped cell reply too", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "tabs.list" }, dir);
  const run = async () => ({
    content: [{ type: "text", text: JSON.stringify({ query: "rust", results: { tabs: [] } }) }],
  });
  const result = await memoryCall(
    "memory_lookup",
    { query: "rust", sources: ["tabs", "history"] },
    run,
    { user: "alice", dataDir: dir },
  );
  const shown = JSON.parse(result.content[0].text);
  assert.deepEqual(
    shown.missing.map((entry) => entry.source),
    ["history"],
  );
  assert.match(shown.missing[0].hint, /graft permissions grant history\.search --user alice/);
});

test("a history.search grant does not enable memory_top (history.top), and vice versa", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "history.search" }, dir);
  const top = fakeCell();
  const refused = await memoryCall("memory_top", { by: "site" }, top.run, {
    user: "alice",
    dataDir: dir,
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /PERMISSION_NEEDED: history\.top/);
  assert.deepEqual(top.calls, []);

  await grantLocalRead({ user: "alice", operation: "history.top" }, dir);
  const allowed = fakeCell();
  await memoryCall("memory_top", { by: "site" }, allowed.run, { user: "alice", dataDir: dir });
  assert.equal(allowed.calls.length, 1);
  assert.match(allowed.calls[0], /browser\.history\.top/);
});

test("revoked, wrong-user and expired grants are all refused without running the cell", async (t) => {
  const dir = await tempDir(t);
  const start = 1_700_000_000_000;
  await grantLocalRead(
    { user: "alice", operation: "tabs.list", ttlSeconds: 60, now: () => start },
    dir,
  );

  const wrongUser = fakeCell();
  const asBob = await memoryCall("memory_lookup", { sources: ["tabs"] }, wrongUser.run, {
    user: "bob",
    dataDir: dir,
    now: () => start + 1_000,
  });
  assert.equal(asBob.isError, true);
  assert.deepEqual(wrongUser.calls, []);

  const expired = fakeCell();
  const late = await memoryCall("memory_lookup", { sources: ["tabs"] }, expired.run, {
    user: "alice",
    dataDir: dir,
    now: () => start + 61_000,
  });
  assert.equal(late.isError, true);
  assert.match(late.content[0].text, /not granted \(the grant expired\)/);
  assert.deepEqual(expired.calls, []);

  await revokeLocalReadGrant({ user: "alice", operation: "tabs.list" }, dir);
  const revoked = fakeCell();
  const after = await memoryCall("memory_lookup", { sources: ["tabs"] }, revoked.run, {
    user: "alice",
    dataDir: dir,
    now: () => start + 1_000,
  });
  assert.equal(after.isError, true);
  assert.deepEqual(revoked.calls, [], "revocation takes effect on the next call, no restart");
});

test("a grant's max-results cap clamps the lookup limit and memory_top's max", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "tabs.list", maxResults: 3 }, dir);
  await grantLocalRead({ user: "alice", operation: "history.top", maxResults: 4 }, dir);
  const lookup = fakeCell();
  await memoryCall("memory_lookup", { sources: ["tabs"], limit: 50 }, lookup.run, {
    user: "alice",
    dataDir: dir,
  });
  assert.match(lookup.calls[0], /"limit":3/);
  const top = fakeCell();
  await memoryCall("memory_top", { max: 90 }, top.run, { user: "alice", dataDir: dir });
  assert.match(top.calls[0], /"max":4/);
});

test("saved sites need their own grant; without one the registry is never read", async (t) => {
  const dir = await tempDir(t);
  const refused = await memoryCall("memory_saved_sites", {}, fakeCell().run, {
    user: "alice",
    dataDir: dir,
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /PERMISSION_NEEDED: savedSites\.list/);
  await grantLocalRead({ user: "alice", operation: "savedSites.list" }, dir);
  const allowed = await memoryCall("memory_saved_sites", {}, fakeCell().run, {
    user: "alice",
    dataDir: dir,
  });
  assert.notEqual(allowed.isError, true, allowed.content?.[0]?.text);
  assert.doesNotThrow(() => JSON.parse(allowed.content[0].text));
});
