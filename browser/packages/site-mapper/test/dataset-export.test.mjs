import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportDataset, rowsToCsv } from "../dist/index.js";

const scope = { identity: "me", site: "x.test", op: "list", query: { q: "a" } };
const idOf = (r) => r.id;
const mk = (id, extra = {}) => ({ id: String(id), name: `n${id}`, ...extra });
const feed =
  (pages, calls = []) =>
  async (req) => {
    calls.push({ ...req });
    const page = pages[String(req.cursor)];
    if (page instanceof Error) throw page;
    return page;
  };
const dirs = async () => ({
  checkpointDir: await mkdtemp(join(tmpdir(), "ds-cp-")),
  outDir: await mkdtemp(join(tmpdir(), "ds-out-")),
});
const SECRET = "SECRET-CURSOR-VALUE-123";

test("complete export dedupes ids, writes csv+json with provenance", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    sourceVersion: "v3",
    fetchPage: feed({
      undefined: { items: [mk(1), mk(2)], nextCursor: "c2" },
      c2: { items: [mk(2), mk(3)] },
    }),
  });
  assert.equal(r.status, "complete");
  assert.equal(r.stopReason, "exhausted");
  assert.deepEqual(
    r.rows.map((x) => x.id),
    ["1", "2", "3"],
  );
  assert.equal(r.provenance.sourceVersion, "v3");
  assert.equal(r.provenance.site, "x.test");
  assert.ok(r.provenance.fetchedAt);
  assert.match(await readFile(r.files.csv, "utf8"), /^id,name\n1,n1\n/);
  assert.equal(JSON.parse(await readFile(r.files.json, "utf8")).rows.length, 3);
});

test("id collision with different content is reported, first row wins, status unknown", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({ undefined: { items: [mk(1), mk(2), mk(1, { name: "other" })] } }),
  });
  assert.equal(r.counts.idCollisions, 1);
  assert.equal(r.rows.find((x) => x.id === "1").name, "n1");
  assert.equal(r.status, "unknown");
});

test("rows without an id are counted, never exported, and block 'complete'", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({ undefined: { items: [mk(1), { name: "no id" }] } }),
  });
  assert.equal(r.counts.missingIds, 1);
  assert.equal(r.rows.length, 1);
  assert.equal(r.status, "unknown");
});

test("repeated cursor stops partial and never leaks the cursor", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({
      undefined: { items: [mk(1)], nextCursor: SECRET },
      [SECRET]: { items: [mk(2)], nextCursor: SECRET },
    }),
  });
  assert.equal(r.stopReason, "repeated-cursor");
  assert.equal(r.status, "partial");
  assert.ok(!JSON.stringify(r).includes(SECRET));
  assert.match(r.cursorFingerprint ?? "x", /^sha256:|^x$/);
});

test("mid-page max-items stops partial and resume finishes without duplicates", async () => {
  const d = await dirs();
  const pages = {
    undefined: { items: [mk(1), mk(2), mk(3)], nextCursor: "c2" },
    c2: { items: [mk(4)] },
  };
  const a = await exportDataset({ scope, ...d, idOf, maxItems: 2, fetchPage: feed(pages) });
  assert.equal(a.status, "partial");
  assert.equal(a.stopReason, "max-items");
  assert.deepEqual(
    a.rows.map((x) => x.id),
    ["1", "2"],
  );
  const b = await exportDataset({ scope, ...d, idOf, fetchPage: feed(pages) });
  assert.equal(b.resumed, true);
  assert.equal(b.status, "complete");
  assert.deepEqual(
    b.rows.map((x) => x.id),
    ["1", "2", "3", "4"],
  );
});

test("interruption mid-run checkpoints; restart resumes from the saved page", async () => {
  const d = await dirs();
  const calls = [];
  const boom = new Error(`network down ${SECRET}`);
  const a = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed(
      { undefined: { items: [mk(1), mk(2)], nextCursor: SECRET }, [SECRET]: boom },
      calls,
    ),
  });
  assert.equal(a.stopReason, "fetch-error");
  assert.equal(a.status, "partial");
  assert.ok(!JSON.stringify(a).includes(SECRET));
  assert.deepEqual(
    a.rows.map((x) => x.id),
    ["1", "2"],
  );
  const calls2 = [];
  const b = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed(
      { undefined: { items: [mk(1), mk(2)], nextCursor: SECRET }, [SECRET]: { items: [mk(3)] } },
      calls2,
    ),
  });
  assert.equal(b.status, "complete");
  assert.equal(calls2[0].cursor, SECRET, "resume skips page one");
  assert.deepEqual(
    b.rows.map((x) => x.id),
    ["1", "2", "3"],
  );
  const files = await readdir(d.checkpointDir);
  assert.ok(files.every((f) => !f.endsWith(".tmp")));
});

test("checkpoint is scoped: a different query or shape does not resume", async () => {
  const d = await dirs();
  const pages = { undefined: { items: [mk(1)], nextCursor: "c2" }, c2: { items: [mk(2)] } };
  await exportDataset({ scope, ...d, idOf, maxPages: 1, fetchPage: feed(pages) });
  const calls = [];
  const other = await exportDataset({
    scope: { ...scope, query: { q: "b" } },
    ...d,
    idOf,
    fetchPage: feed(pages, calls),
  });
  assert.equal(other.resumed, false);
  assert.equal(calls[0].cursor, undefined);
  const shaped = await exportDataset({
    scope: { ...scope, shape: "s" },
    shapeFields: { id: "id" },
    ...d,
    idOf,
    fetchPage: feed(pages),
  });
  assert.equal(shaped.resumed, false);
  assert.deepEqual(shaped.columns, ["id"]);
});

test("incremental refresh needs newest-first; it prepends new rows and updates changed ones", async () => {
  const d = await dirs();
  const first = await exportDataset({
    scope,
    ...d,
    idOf,
    ordering: "newest-first",
    fetchPage: feed({ undefined: { items: [mk(3), mk(2), mk(1)] } }),
  });
  assert.equal(first.status, "complete");
  const second = await exportDataset({
    scope,
    ...d,
    idOf,
    ordering: "newest-first",
    incremental: true,
    fetchPage: feed({
      undefined: { items: [mk(5), mk(4), mk(3, { name: "renamed" }), mk(2)], nextCursor: "c2" },
      c2: { items: [mk(1)] },
    }),
  });
  assert.equal(second.incremental, true);
  assert.equal(second.stopReason, "known-id");
  assert.deepEqual(
    second.rows.map((x) => x.id),
    ["5", "4", "3", "2", "1"],
  );
  assert.equal(second.rows.find((x) => x.id === "3").name, "renamed");
  assert.equal(second.counts.updated, 1);
  assert.equal(second.deletionsChecked, false);
});

test("incremental without declared ordering falls back to a full read", async () => {
  const d = await dirs();
  const pages = { undefined: { items: [mk(1), mk(2)] } };
  await exportDataset({ scope, ...d, idOf, fetchPage: feed(pages) });
  const again = await exportDataset({
    scope,
    ...d,
    idOf,
    incremental: true,
    fetchPage: feed(pages),
  });
  assert.equal(again.incremental, false);
  assert.equal(again.stopReason, "exhausted");
});

test("reordered source mid-incremental is flagged, new rows kept, status unknown", async () => {
  const d = await dirs();
  await exportDataset({
    scope,
    ...d,
    idOf,
    ordering: "newest-first",
    fetchPage: feed({ undefined: { items: [mk(2), mk(1)] } }),
  });
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    ordering: "newest-first",
    incremental: true,
    fetchPage: feed({ undefined: { items: [mk(2), mk(9), mk(1)] } }),
  });
  assert.equal(r.orderingViolations, 1);
  assert.equal(r.status, "unknown");
  assert.ok(r.rows.some((x) => x.id === "9"));
  assert.equal(r.rows.length, 3, "nothing is deleted");
});

test("schema drift is reported and csv columns are the union", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({ undefined: { items: [mk(1), { id: "2", extra: "x" }] } }),
  });
  assert.deepEqual(r.drift, { added: ["extra"], missing: ["name"] });
  assert.deepEqual(r.columns, ["id", "name", "extra"]);
});

test("sensitive fields are masked and csv guards spreadsheet formulas", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({ undefined: { items: [mk(1, { access_token: "tok", note: "=SUM(A1)" })] } }),
  });
  assert.equal(r.rows[0].access_token, "<redacted>");
  const csv = await readFile(r.files.csv, "utf8");
  assert.ok(!csv.includes("tok,"));
  assert.ok(csv.includes("'=SUM(A1)"));
  assert.equal(rowsToCsv([{ a: 'q"x', b: -5 }], ["a", "b"]), 'a,b\n"q""x",-5\n');
});

test("claimed total that disagrees makes the verdict unknown", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    fetchPage: feed({ undefined: { items: [mk(1)], total: 5 } }),
  });
  assert.equal(r.status, "unknown");
});

test("max-pages is partial", async () => {
  const d = await dirs();
  const r = await exportDataset({
    scope,
    ...d,
    idOf,
    maxPages: 1,
    fetchPage: feed({ undefined: { items: [mk(1)], nextCursor: "c2" }, c2: { items: [mk(2)] } }),
  });
  assert.equal(r.status, "partial");
  assert.equal(r.stopReason, "max-pages");
});
