// graft sites clutter filter: zero-operation and ephemeral loopback/LAN entries are
// hidden by default and shown with --all. Pure filtering, no registry or browser.
import assert from "node:assert/strict";
import test from "node:test";
import { isEphemeralSite, visibleSites } from "../dist/sites-cmd.js";

const entries = [
  { site: "discord.com", operations: 42, updated: "2026-01-01" },
  { site: "empty.example.com", operations: 0, updated: "2026-01-01" },
  { site: "127.0.0.1", operations: 3, updated: "2026-01-01" },
  { site: "127.0.0.1:5173", operations: 3, updated: "2026-01-01" },
  { site: "localhost", operations: 3, updated: "2026-01-01" },
  { site: "192.168.1.20", operations: 3, updated: "2026-01-01" },
  { site: "10.0.0.5", operations: 3, updated: "2026-01-01" },
  { site: "172.31.4.4", operations: 3, updated: "2026-01-01" },
  { site: "172.32.4.4", operations: 3, updated: "2026-01-01" },
];

test("ephemeral hosts are loopback and private addresses", () => {
  for (const host of [
    "127.0.0.1",
    "127.0.0.1:5173",
    "localhost",
    "::1",
    "192.168.1.20",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "http://192.168.0.9/x",
  ])
    assert.equal(isEphemeralSite(host), true, host);
  for (const host of ["discord.com", "172.32.4.4", "192.169.1.1", "8.8.8.8"])
    assert.equal(isEphemeralSite(host), false, host);
});

test("visibleSites hides 0-op and ephemeral entries unless --all", () => {
  assert.deepEqual(
    visibleSites(entries, false).map((e) => e.site),
    ["discord.com", "172.32.4.4"],
  );
  assert.deepEqual(
    visibleSites(entries, true).map((e) => e.site),
    entries.map((e) => e.site),
  );
});
