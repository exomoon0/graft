import assert from "node:assert/strict";
import test from "node:test";
import { pageRows } from "../dist/ability-records.js";
import { DOM_PAGER_SCAN_EXPRESSION, scanDomPager } from "../dist/infer/pagination.js";

const rows = (ids) => ids.map((id) => ({ id: String(id), title: `item ${id}` }));

test("G07: HMAC-signed cursors reject tampering, unsigned legacy tokens, and cross-query/origin replay", () => {
  const secret = "test-cursor-secret-32-bytes-long";
  const page1 = pageRows(rows([1, 2, 3, 4]), {
    limit: 2,
    origin: "https://example.com",
    inputs: { q: "books" },
    secret,
  });
  assert.ok(page1.next_cursor?.startsWith("pc1."));
  assert.equal(page1.next_cursor.split(".").length, 3);

  const page2 = pageRows(rows([1, 2, 3, 4]), {
    limit: 2,
    cursor: page1.next_cursor,
    origin: "https://example.com",
    inputs: { q: "books" },
    secret,
  });
  assert.deepEqual(
    page2.items.map((r) => r.id),
    ["3", "4"],
  );
  assert.equal(page2.has_more, false);

  const [prefix, , sig] = page1.next_cursor.split(".");
  const tamperedPayload = Buffer.from(JSON.stringify({ v: 1, o: 0, k: [] })).toString("base64url");
  assert.throws(
    () =>
      pageRows(rows([1, 2, 3, 4]), {
        limit: 2,
        cursor: `${prefix}.${tamperedPayload}.${sig}`,
        origin: "https://example.com",
        inputs: { q: "books" },
        secret,
      }),
    /ABILITY_BAD_CURSOR/,
  );

  const legacy = Buffer.from(JSON.stringify({ o: 2, k: ["1", "2"] })).toString("base64url");
  assert.throws(
    () => pageRows(rows([1, 2, 3, 4]), { limit: 2, cursor: legacy, secret }),
    /ABILITY_BAD_CURSOR/,
  );

  assert.throws(
    () =>
      pageRows(rows([1, 2, 3, 4]), {
        limit: 2,
        cursor: page1.next_cursor,
        origin: "https://example.com",
        inputs: { q: "movies" },
        secret,
      }),
    /ABILITY_BAD_CURSOR/,
  );

  assert.throws(
    () =>
      pageRows(rows([1, 2, 3, 4]), {
        limit: 2,
        cursor: page1.next_cursor,
        origin: "https://other.example",
        inputs: { q: "books" },
        secret,
      }),
    /ABILITY_BAD_CURSOR/,
  );
});

test("G07: one-pass DOM pager scanner deduplicates URLs and picks next/load_more/page_number", () => {
  assert.match(DOM_PAGER_SCAN_EXPRESSION, /querySelectorAll/);

  const res = scanDomPager(
    [
      { text: "Prev", href: "/items?page=1", rel: "prev", inPagerContainer: true, tag: "a" },
      { text: "2", href: "/items?page=2", ariaCurrent: "page", inPagerContainer: true, tag: "a" },
      { text: "Next", href: "/items?page=3", rel: "next", inPagerContainer: true, tag: "a" },
      { text: "Next", href: "/items?page=3", inPagerContainer: true, tag: "a" },
      { text: "3", href: "/items?page=3", inPagerContainer: true, tag: "a" },
    ],
    "https://example.com/items?page=2",
  );
  assert.equal(res.kind, "next");
  assert.equal(res.next?.href, "https://example.com/items?page=3");
  assert.equal(res.prev?.href, "https://example.com/items?page=1");
  assert.equal(res.duplicatesSkipped, 2);

  const loadMore = scanDomPager([{ text: "Load more", tag: "button" }]);
  assert.equal(loadMore.kind, "load_more");

  const byNum = scanDomPager(
    [
      { text: "1", href: "/p/1", inPagerContainer: true, tag: "a" },
      { text: "2", href: "/p/2", ariaCurrent: "page", inPagerContainer: true, tag: "a" },
      { text: "3", href: "/p/3", inPagerContainer: true, tag: "a" },
    ],
    "https://example.com/p/2",
  );
  assert.equal(byNum.kind, "page_number");
  assert.equal(byNum.next?.text, "3");
});
