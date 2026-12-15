// ASTRA queue features: sql --fresh, approvals watch, compile --verify reporting, and the
// stream/trace/sites CLI repairs. Mapped operations, the approvals inbox and python3 are
// faked (spawn injection / fake fetch / a real loopback webhook server): no browser, no daemon.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "browserkit/dist/args.js";
import { runSql } from "../dist/sql-cmd.js";
import {
  assertReadOnlyQuery,
  parseFreshDuration,
  readSyncMeta,
  staleSyncEntries,
  syncResult,
  tablesInQuery,
} from "../dist/sql-store.js";
import { runApprovals, APPROVALS_HELP } from "../dist/approvals-cmd.js";
import { verifyPythonFile } from "../dist/mcp-commands.js";
import { parseStreamArgs } from "../dist/stream-cmd.js";
import { parseTraceLast } from "../dist/trace-cmd.js";
import { visibleSites } from "../dist/sites-cmd.js";

const args = (argv) => parseArgs(argv);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// --- graft sql --fresh -----------------------------------------------------

test("parseFreshDuration: units, compounds, bare seconds, and junk is usage", () => {
  assert.equal(parseFreshDuration("30s"), 30_000);
  assert.equal(parseFreshDuration("5m"), 300_000);
  assert.equal(parseFreshDuration("1h"), 3_600_000);
  assert.equal(parseFreshDuration("2d"), 172_800_000);
  assert.equal(parseFreshDuration("500ms"), 500);
  assert.equal(parseFreshDuration("1h30m"), 5_400_000);
  assert.equal(parseFreshDuration("90"), 90_000);
  for (const bad of ["", "soon", "5x", "-1h", "h5"])
    assert.throws(() => parseFreshDuration(bad), /Usage: graft sql --fresh/, bad);
});

test("tablesInQuery finds FROM/JOIN targets (quoted, schema'd) and ignores strings", () => {
  assert.deepEqual(
    tablesInQuery(
      `SELECT * FROM shop_test_list_items i JOIN "shop_test_list_authors" a ON a.id = i.author_id ` +
        `WHERE i.note = 'FROM nowhere; DROP'`,
    ),
    ["shop_test_list_items", "shop_test_list_authors"],
  );
  assert.deepEqual(tablesInQuery("SELECT * FROM main.web_items"), ["web_items"]);
  assert.deepEqual(tablesInQuery("SELECT 1"), []);
});

test("staleSyncEntries: only queried tables older than the duration", () => {
  const meta = [
    {
      site: "shop.test",
      operation: "listItems",
      table: "shop_test_list_items",
      syncedAt: 0,
      rows: 1,
    },
    {
      site: "shop.test",
      operation: "listAuthors",
      table: "shop_test_list_authors",
      syncedAt: 90_000,
      rows: 1,
    },
    {
      site: "news.test",
      operation: "listPosts",
      table: "news_test_list_posts",
      syncedAt: 0,
      rows: 1,
    },
  ];
  const stale = staleSyncEntries(
    meta,
    ["shop_test_list_authors", "shop_test_list_items", "cte_name"],
    100_000,
    60_000,
  );
  assert.deepEqual(
    stale.map((entry) => entry.table),
    ["shop_test_list_items"],
  );
});

test("syncResult records sync meta; a semicolon inside a string literal still queries", async (t) => {
  const dir = await tempDir(t, "graft-sql-fresh-");
  const db = join(dir, "web.sqlite");
  syncResult(db, "shop.test", "listItems", [{ id: 1, note: "a;b" }], 1_000);
  const meta = readSyncMeta(db);
  assert.deepEqual(meta, [
    {
      site: "shop.test",
      operation: "listItems",
      table: "shop_test_list_items",
      syncedAt: 1_000,
      rows: 1,
    },
  ]);
  assert.equal(assertReadOnlyQuery("SELECT ';' AS x"), "SELECT ';' AS x");
  assert.throws(() => assertReadOnlyQuery("SELECT 1; SELECT 2"), /one read-only query/);
});

test("runSql --fresh re-syncs only the stale queried table, then answers", async (t) => {
  const dir = await tempDir(t, "graft-sql-fresh-");
  const db = join(dir, "web.sqlite");
  const now = 10_000_000;
  syncResult(db, "shop.test", "listItems", [{ id: 1, name: "old" }], now - 3_600_000);
  syncResult(db, "shop.test", "listAuthors", [{ id: 9, name: "Ana" }], now - 1_000);
  const io = { stdout: "", stderr: "" };
  const called = [];
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    now: () => now,
    assertReadOperation: async () => undefined,
    callOperation: async (site, op) => {
      called.push([site, op]);
      return [{ id: 1, name: "fresh" }];
    },
    syncOne: (dbPath, site, op, result) => syncResult(dbPath, site, op, result, now),
  };
  const query =
    "SELECT name FROM shop_test_list_items UNION ALL SELECT name FROM shop_test_list_authors";
  // UNION ALL keeps both tables "queried"; the authors table is fresh and must not re-sync.
  const code = await runSql(args([query, "--db", db, "--fresh", "5m"]), deps);
  assert.equal(code, 0, io.stderr);
  assert.deepEqual(called, [["shop.test", "listItems"]]);
  assert.match(io.stderr, /--fresh 5m: synced shop_test_list_items \(1 rows, was 3600s old\)/);
  assert.deepEqual(JSON.parse(io.stdout), [{ name: "fresh" }, { name: "Ana" }]);
  assert.equal(readSyncMeta(db).find((e) => e.table === "shop_test_list_items").syncedAt, now);
});

test("runSql --fresh with nothing stale says so and calls nothing; bad duration exits 2", async (t) => {
  const dir = await tempDir(t, "graft-sql-fresh-");
  const db = join(dir, "web.sqlite");
  syncResult(db, "shop.test", "listItems", [{ id: 1 }], 5_000_000);
  const io = { stdout: "", stderr: "" };
  let calls = 0;
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    now: () => 5_010_000,
    callOperation: async () => {
      calls++;
      return [];
    },
  };
  assert.equal(
    await runSql(args(["SELECT * FROM shop_test_list_items", "--db", db, "--fresh", "1h"]), deps),
    0,
  );
  assert.equal(calls, 0);
  assert.match(io.stderr, /--fresh 1h: every queried table is fresh enough/);

  const bad = { stdout: "", stderr: "" };
  assert.equal(
    await runSql(args(["SELECT * FROM shop_test_list_items", "--db", db, "--fresh", "soon"]), {
      stdout: (text) => (bad.stdout += text),
      stderr: (text) => (bad.stderr += text),
    }),
    2,
  );
  assert.match(bad.stderr, /Usage: graft sql --fresh/);
});

// --- graft approvals watch ---------------------------------------------------

const approvalsConnection = {
  url: "http://127.0.0.1:1234/approvals#token=tok123",
  origin: "http://127.0.0.1:1234",
  port: 1234,
};

test("approvals watch streams waiting/resolved NDJSON and posts webhook events", async (t) => {
  const posts = [];
  const webhookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      posts.push(JSON.parse(body));
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((done) => webhookServer.listen(0, "127.0.0.1", done));
  t.after(() => webhookServer.close());
  const webhook = `http://127.0.0.1:${webhookServer.address().port}/hook`;

  const waiting = {
    id: "w1",
    site: "github.com",
    message: "Please sign in",
    kindLabel: "Sign-in",
    since: "2026-01-01T00:00:00Z",
  };
  const sequence = [[waiting], [waiting], [], [waiting]];
  let poll = 0;
  const fetchImpl = async (url, init) => {
    if (String(url) === webhook) return fetch(url, init); // the real loopback server above
    const entries = sequence[Math.min(poll++, sequence.length - 1)];
    return { ok: true, status: 200, text: async () => JSON.stringify({ entries }) };
  };
  const io = { stdout: "", stderr: "" };
  const sleeps = [];
  const code = await runApprovals(args(["watch", "--webhook", webhook, "--interval", "7"]), {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    loadConnection: async () => approvalsConnection,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => Date.parse("2026-01-02T00:00:00Z"),
    maxPolls: 4,
  });
  assert.equal(code, 0, io.stderr);
  const lines = io.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => [line.event, line.id]),
    [
      ["waiting", "w1"],
      ["resolved", "w1"],
      ["waiting", "w1"],
    ],
  );
  assert.equal(lines[0].ts, "2026-01-02T00:00:00.000Z");
  assert.equal(lines[0].message, "Please sign in");
  assert.deepEqual(
    posts.map((post) => post.event),
    ["waiting", "resolved", "waiting"],
  );
  assert.deepEqual(sleeps, [7000, 7000, 7000], "interval between polls, none after the cap");
});

test("approvals watch: bad interval/webhook are usage (2) before any polling", async () => {
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    loadConnection: async () => approvalsConnection,
    fetchImpl: async () => {
      throw new Error("must not poll");
    },
  };
  assert.equal(await runApprovals(args(["watch", "--interval", "0"]), deps), 2);
  assert.match(io.stderr, /--interval must be/);
  io.stderr = "";
  assert.equal(await runApprovals(args(["watch", "--webhook", "not a url"]), deps), 2);
  assert.match(io.stderr, /--webhook is not a URL/);
  assert.match(APPROVALS_HELP, /graft approvals watch/);
});

// --- graft compile --lang py --verify ---------------------------------------

test("verifyPythonFile: ok / skipped / required-missing / compile failure, via a fake spawn", () => {
  const enoent = () => ({ status: null, error: { code: "ENOENT" } });
  const ok = () => ({ status: 0 });
  const bad = () => ({ status: 1, stderr: "SyntaxError: nope" });
  assert.equal(verifyPythonFile("x.py", false, ok), "ok");
  assert.equal(verifyPythonFile("x.py", true, ok), "ok");
  assert.equal(verifyPythonFile("x.py", false, enoent), "skipped");
  assert.throws(() => verifyPythonFile("x.py", true, enoent), /--verify needs python3/);
  assert.throws(() => verifyPythonFile("x.py", false, bad), /does not compile[\s\S]*SyntaxError/);
});

test("verifyPythonFile with the real python3, when present", async (t) => {
  const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (probe.error?.code === "ENOENT") return t.skip("python3 not on PATH");
  const dir = await tempDir(t, "graft-pyverify-");
  const good = join(dir, "good.py");
  const broken = join(dir, "broken.py");
  await writeFile(good, "VALUE = 1\n");
  await writeFile(broken, "def broken(:\n");
  assert.equal(verifyPythonFile(good, true), "ok");
  assert.throws(() => verifyPythonFile(broken, true), /SyntaxError/);
});

test("graft compile --verify with --lang ts is refused before touching any site", async (t) => {
  const dir = await tempDir(t, "graft-compile-verify-");
  const { status, stderr } = spawnSync(
    process.execPath,
    [cli, "compile", "example.com", "--lang", "ts", "--verify"],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, GRAFT_DATA_DIR: join(dir, "data") },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /--verify only applies to --lang py/);
});

// --- stream / trace / sites repairs ------------------------------------------

test("stream: --dedupe with --ws is refused; with --op it parses", () => {
  assert.throws(
    () => parseStreamArgs(args(["example.com", "--ws", "wss://x", "--dedupe"])),
    /--dedupe only applies to --op/,
  );
  const options = parseStreamArgs(args(["example.com", "--op", "listItems", "--dedupe"]));
  assert.equal(options.dedupe, true);
});

test("trace --last: positive integers only, no silent default for junk", () => {
  assert.equal(parseTraceLast(undefined), 20);
  assert.equal(parseTraceLast("5"), 5);
  for (const bad of [true, "0", "-3", "abc", "2.5"])
    assert.throws(() => parseTraceLast(bad), /--last <positive integer>/, String(bad));
});

test("sites: duplicate registry rows collapse to the entry with the most operations", () => {
  const rows = visibleSites(
    [
      { site: "a.com", operations: 2, updated: "2026-01-01" },
      { site: "a.com", operations: 5, updated: "2026-01-02" },
      { site: "a.com", operations: 5, updated: "2026-01-03" },
      { site: "b.com", operations: 0, updated: "2026-01-01" },
      { site: "127.0.0.1", operations: 9, updated: "2026-01-01" },
    ],
    false,
  );
  assert.deepEqual(rows, [{ site: "a.com", operations: 5, updated: "2026-01-03" }]);
  assert.equal(
    visibleSites([{ site: "127.0.0.1", operations: 9, updated: "2026-01-01" }], true).length,
    1,
  );
});
