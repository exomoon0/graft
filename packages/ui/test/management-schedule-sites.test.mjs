import test from "node:test";
import assert from "node:assert/strict";
import { selectedSiteEntry, siteEntries, siteHost } from "../dist/management-site-page.js";

test("site hosts are normalized and deep links to unknown sites get a page", () => {
  assert.equal(siteHost("  WWW.Example.COM "), "example.com");
  const entries = siteEntries(
    [{ site: "www.example.com" }],
    ["Example.com"],
    [{ sites: ["example.com"] }],
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].host, "example.com");
  assert.equal(entries[0].blocked, true);
  assert.equal(entries[0].routines.length, 1);
  assert.ok(entries[0].mapped);
  assert.equal(selectedSiteEntry(entries, "www.example.com"), entries[0]);
  const boostOnly = selectedSiteEntry(entries, "boosted.dev");
  assert.equal(boostOnly?.host, "boosted.dev");
  assert.equal(boostOnly?.mapped, undefined);
  assert.equal(selectedSiteEntry(entries, ""), undefined);
});
