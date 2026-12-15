// graft sql: SQLite projection into <site_slug>_<op_slug> tables, joins over the shelf, the
// --db path and --op selection, read-only queries, JSON/table answers and clean empty results.
// The mapped operations are fakes and the database is a temp file: no browser, no network.
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { runSql } from "../dist/sql-cmd.js";
import {
  assertReadOnlyQuery,
  defaultDbPath,
  formatRows,
  queryRows,
  rowsFromResult,
  slugify,
  syncResult,
  tableNameFor,
} from "../dist/sql-store.js";

const args = (argv) => parseArgs(argv);

async function tempDb(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-sql-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "shelf", "web.sqlite");
}

test("slugs and table names: <site_slug>_<op_slug>", () => {
  assert.equal(slugify("News.Site"), "news_site");
  assert.equal(slugify("listInbox"), "list_inbox");
  assert.equal(slugify("  --weird--name-- "), "weird_name");
  assert.equal(tableNameFor("substack.com", "listInbox"), "substack_com_list_inbox");
  assert.equal(tableNameFor("example.com", "9lives"), "example_com_s_9lives");
  // Readable snake-case tables: camelCase operation ids split into words.
  assert.equal(slugify("listUsersGuilds"), "list_users_guilds");
  assert.equal(slugify("getURLPath"), "get_url_path");
  assert.equal(tableNameFor("discord.com", "listUsersGuilds"), "discord_com_list_users_guilds");
});

test("rowsFromResult unpacks data/items envelopes by key, before size", () => {
  assert.deepEqual(rowsFromResult({ data: [{ id: 1 }], other: [{ id: 9 }, { id: 10 }] }), [
    { id: 1 },
  ]);
  assert.deepEqual(rowsFromResult({ items: [{ id: 2 }], total: 5 }), [{ id: 2 }]);
  assert.deepEqual(rowsFromResult({ results: [{ id: 3 }] }), [{ id: 3 }]);
  assert.deepEqual(rowsFromResult({ data: [] }), []);
  assert.deepEqual(rowsFromResult([{ id: 4 }]), [{ id: 4 }]);
});

test("default db path honours XDG_DATA_HOME, else ~/.local/share/graft", () => {
  assert.equal(defaultDbPath({ XDG_DATA_HOME: "/data" }), "/data/graft/web.sqlite");
  assert.ok(defaultDbPath({}).endsWith("/.local/share/graft/web.sqlite"));
});

test("projection types columns, JSON-encodes nested values, and rowsFromResult finds items", async (t) => {
  const db = await tempDb(t);
  const projection = syncResult(db, "shop.test", "listItems", [
    { id: 1, price: 9.5, name: "lamp", meta: { tags: ["a"] }, gone: null },
    { id: 2, price: 3, name: "desk", meta: { tags: [] }, gone: true },
  ]);
  assert.equal(projection.table, "shop_test_list_items");
  assert.equal(projection.rows, 2);
  const rows = queryRows(
    db,
    `SELECT id, price, typeof(id) AS id_type, typeof(price) AS price_type, meta, gone FROM ${projection.table} ORDER BY id`,
  );
  assert.equal(rows[0].id_type, "integer");
  assert.equal(rows[0].price_type, "real");
  assert.equal(rows[0].price, 9.5);
  assert.equal(rows[0].gone, null);
  assert.equal(typeof rows[0].meta, "string");
  assert.deepEqual(JSON.parse(rows[0].meta), { tags: ["a"] });
  assert.equal(rows[1].gone, 1);
  assert.deepEqual(rowsFromResult({ total: 1, items: [{ id: 9 }] }), [{ id: 9 }]);
  assert.deepEqual(rowsFromResult({ id: 1 }), [{ id: 1 }]);
  assert.deepEqual(rowsFromResult("plain"), [{ value: "plain" }]);
});

test("two synced tables join on their keys", async (t) => {
  const db = await tempDb(t);
  syncResult(db, "news.test", "listAuthors", [
    { id: 1, name: "Ana" },
    { id: 2, name: "Bo" },
  ]);
  syncResult(db, "news.test", "listPosts", [{ id: 10, author_id: 2, title: "Hi" }]);
  const rows = queryRows(
    db,
    `SELECT p.title, a.name AS author FROM news_test_list_posts p
     JOIN news_test_list_authors a ON a.id = p.author_id`,
  );
  assert.deepEqual(rows, [{ title: "Hi", author: "Bo" }]);
});

test("sync via runSql: --op selects one read, receipts on stderr, JSON summary on stdout", async (t) => {
  const db = await tempDb(t);
  const io = { stdout: "", stderr: "" };
  const called = [];
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    listReadOperations: async () => ["listItems", "listOther"],
    assertReadOperation: async () => undefined,
    callOperation: async (site, op) => {
      called.push(op);
      return [{ id: 1, name: "only" }];
    },
  };
  const code = await runSql(args(["sync", "shop.test", "--op", "listItems", "--db", db]), deps);
  assert.equal(code, 0);
  assert.deepEqual(called, ["listItems"]);
  assert.match(io.stderr, /synced shop_test_list_items \(1 rows\)/);
  const summary = JSON.parse(io.stdout);
  assert.equal(summary.db, db);
  assert.deepEqual(summary.tables, [
    { table: "shop_test_list_items", rows: 1, columns: ["id", "name"] },
  ]);
  await stat(db);
});

test("sync without --op syncs every read operation; a write op is refused with exit 2", async (t) => {
  const db = await tempDb(t);
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    listReadOperations: async () => ["aOp", "bOp"],
    callOperation: async (site, op) => [{ op }],
  };
  assert.equal(await runSql(args(["sync", "s.test", "--db", db]), deps), 0);
  assert.deepEqual(
    JSON.parse(io.stdout).tables.map((entry) => entry.table),
    ["s_test_a_op", "s_test_b_op"],
  );
  const refused = { stdout: "", stderr: "" };
  const bad = {
    stdout: (text) => (refused.stdout += text),
    stderr: (text) => (refused.stderr += text),
    assertReadOperation: async () => {
      throw new Error("sendIt on s.test is not a read operation");
    },
    callOperation: async () => {
      throw new Error("must not be called");
    },
  };
  assert.equal(await runSql(args(["sync", "s.test", "--op", "sendIt", "--db", db]), bad), 2);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /not a read operation/);
});

test("query answers: JSON by default, table on request, [] for an empty result", async (t) => {
  const db = await tempDb(t);
  syncResult(db, "s.test", "listItems", [{ id: 1, name: "one" }]);
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
  };
  assert.equal(await runSql(args([`SELECT name FROM s_test_list_items`, "--db", db]), deps), 0);
  assert.deepEqual(JSON.parse(io.stdout), [{ name: "one" }]);
  io.stdout = "";
  assert.equal(
    await runSql(args([`SELECT name FROM s_test_list_items`, "--db", db, "--table"]), deps),
    0,
  );
  assert.match(io.stdout, /^name\n----\none\n$/);
  io.stdout = "";
  assert.equal(
    await runSql(args([`SELECT name FROM s_test_list_items WHERE id = 99`, "--db", db]), deps),
    0,
  );
  assert.equal(io.stdout, "[]\n");
  assert.equal(io.stderr, "");
});

test("read-only gate: writes, WITH...DELETE and second statements never run", async (t) => {
  const db = await tempDb(t);
  syncResult(db, "s.test", "listItems", [{ id: 1 }]);
  assert.throws(() => assertReadOnlyQuery("INSERT INTO t VALUES (1)"), /read-only/);
  assert.throws(() => assertReadOnlyQuery("WITH x AS (SELECT 1) DELETE FROM t"), /read-only/);
  assert.throws(() => assertReadOnlyQuery("SELECT 1; SELECT 2"), /one read-only query/);
  assert.equal(assertReadOnlyQuery("  select id from t; "), "select id from t");
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
  };
  assert.equal(await runSql(args(["DELETE FROM s_test_list_items", "--db", db]), deps), 2);
  assert.equal(io.stdout, "");
  assert.deepEqual(queryRows(db, "SELECT id FROM s_test_list_items"), [{ id: 1 }]);
});

test("sync with no read operations points at graft sites, never the stale graft ops", async (t) => {
  const db = await tempDb(t);
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    listReadOperations: async () => [],
    callOperation: async () => {
      throw new Error("must not be called");
    },
  };
  assert.equal(await runSql(args(["sync", "shop.test", "--db", db]), deps), 1);
  assert.match(io.stderr, /has no read operations to sync/);
  assert.match(io.stderr, /graft sites/);
  assert.ok(!io.stderr.includes("graft ops"), "no stale graft ops hint");
});

test("a query before any sync explains the shelf is empty instead of raw sqlite errors", async (t) => {
  const db = await tempDb(t);
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    // The exact raw error node:sqlite raises for a not-yet-created shelf file.
    query: () => {
      throw new Error("unable to open database file");
    },
  };
  assert.equal(await runSql(args(["SELECT * FROM anything", "--db", db]), deps), 1);
  assert.match(io.stderr, /No synced tables yet\. Run: graft sql sync <site> --op <op>/);
  assert.ok(!io.stderr.includes("unable to open database file"));
});

test("a query against a missing shelf fails cleanly on stderr", async (t) => {
  const db = await tempDb(t);
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
  };
  assert.equal(await runSql(args(["SELECT * FROM nowhere", "--db", db]), deps), 1);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /^graft sql: /);
  assert.equal(formatRows([], "table"), "no rows\n");
  assert.equal(formatRows([], "json"), "[]\n");
});
