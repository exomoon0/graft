// User-scoped least-privilege grants for local reads: one user + one operation (+ optional
// expiry/cap), deny by default, revocation immediate and persistent across "restarts" (a fresh
// load from the same data dir), file mode 600. Pure node, temp dirs, injected clocks.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertLocalReadGrant,
  checkLocalReadGrant,
  grantLocalRead,
  isLocalReadOperation,
  loadUserGrants,
  resolveGrantUser,
  revokeLocalReadGrant,
  userGrantsPath,
} from "../dist/index.js";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-user-grants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("no grant refuses with PERMISSION_NEEDED and a grant-command hint", async (t) => {
  const dir = await tempDir(t);
  const check = await checkLocalReadGrant({ user: "alice", operation: "history.search" }, dir);
  assert.equal(check.ok, false);
  assert.equal(check.code, "PERMISSION_NEEDED");
  assert.match(check.hint, /graft permissions grant history\.search --user alice/);
  await assert.rejects(
    assertLocalReadGrant({ user: "alice", operation: "history.search" }, dir),
    /^Error: PERMISSION_NEEDED: history\.search for user "alice" is not granted\. Grant it with: graft permissions grant history\.search --user alice$/,
  );
});

test("one operation's grant enables only that operation, for only that user", async (t) => {
  const dir = await tempDir(t);
  const grant = await grantLocalRead({ user: "alice", operation: "history.search" }, dir);
  assert.equal(grant.user, "alice");
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "history.search" }, dir)).ok,
    true,
  );
  // Least privilege: sibling operations stay refused, including history.top.
  for (const operation of ["history.top", "bookmarks.search", "downloads.list", "tabs.list"]) {
    const check = await checkLocalReadGrant({ user: "alice", operation }, dir);
    assert.equal(check.ok, false, `${operation} must not be enabled by history.search`);
    assert.equal(check.code, "PERMISSION_NEEDED");
  }
  // And the same operation for another user is refused.
  assert.equal(
    (await checkLocalReadGrant({ user: "bob", operation: "history.search" }, dir)).ok,
    false,
  );
});

test("grants persist across a restart and revocation is immediate and persistent", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "downloads.list", maxResults: 5 }, dir);
  // "Restart": no shared in-memory state exists; a fresh load from disk still sees the grant.
  const reloaded = await loadUserGrants(dir);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].maxResults, 5);
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "downloads.list" }, dir)).ok,
    true,
  );

  assert.equal(
    await revokeLocalReadGrant({ user: "alice", operation: "downloads.list" }, dir),
    true,
  );
  // Immediate: the very next check refuses, and a fresh load agrees.
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "downloads.list" }, dir)).ok,
    false,
  );
  assert.deepEqual(await loadUserGrants(dir), []);
  // Revoking again (or an unknown id) reports false instead of pretending.
  assert.equal(
    await revokeLocalReadGrant({ user: "alice", operation: "downloads.list" }, dir),
    false,
  );
  assert.equal(await revokeLocalReadGrant({ id: "nope" }, dir), false);
});

test("revoke by id removes exactly that grant", async (t) => {
  const dir = await tempDir(t);
  const a = await grantLocalRead({ user: "alice", operation: "tabs.list" }, dir);
  await grantLocalRead({ user: "alice", operation: "topSites.list" }, dir);
  assert.equal(await revokeLocalReadGrant({ id: a.id }, dir), true);
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "tabs.list" }, dir)).ok,
    false,
  );
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "topSites.list" }, dir)).ok,
    true,
  );
});

test("expiry is respected: valid before, GRANT_EXPIRED at and after the deadline", async (t) => {
  const dir = await tempDir(t);
  const start = 1_700_000_000_000;
  const grant = await grantLocalRead(
    { user: "alice", operation: "bookmarks.search", ttlSeconds: 60, now: () => start },
    dir,
  );
  assert.equal(grant.expiresAt, new Date(start + 60_000).toISOString());
  assert.equal(
    (
      await checkLocalReadGrant(
        { user: "alice", operation: "bookmarks.search", now: () => start + 59_999 },
        dir,
      )
    ).ok,
    true,
  );
  const atDeadline = await checkLocalReadGrant(
    { user: "alice", operation: "bookmarks.search", now: () => start + 60_000 },
    dir,
  );
  assert.equal(atDeadline.ok, false);
  assert.equal(atDeadline.code, "GRANT_EXPIRED");
  assert.match(atDeadline.hint, /graft permissions grant bookmarks\.search --user alice/);
  await assert.rejects(
    assertLocalReadGrant(
      { user: "alice", operation: "bookmarks.search", now: () => start + 61_000 },
      dir,
    ),
    /PERMISSION_NEEDED: bookmarks\.search for user "alice" is not granted \(the grant expired\)/,
  );
});

test("re-granting the same user+operation replaces the old grant (one live grant per pair)", async (t) => {
  const dir = await tempDir(t);
  const first = await grantLocalRead(
    { user: "alice", operation: "history.search", maxResults: 5 },
    dir,
  );
  const second = await grantLocalRead(
    { user: "alice", operation: "history.search", maxResults: 9 },
    dir,
  );
  assert.notEqual(first.id, second.id);
  const grants = await loadUserGrants(dir);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].id, second.id);
  assert.equal(grants[0].maxResults, 9);
});

test("invalid operations, users, caps and ttls are refused before anything is stored", async (t) => {
  const dir = await tempDir(t);
  await assert.rejects(
    grantLocalRead({ user: "alice", operation: "bookmarks.create" }, dir),
    /history\.search/,
  );
  await assert.rejects(
    grantLocalRead({ user: "alice smith", operation: "tabs.list" }, dir),
    /--user/,
  );
  await assert.rejects(grantLocalRead({ user: "", operation: "tabs.list" }, dir), /--user/);
  await assert.rejects(
    grantLocalRead({ user: "alice", operation: "tabs.list", maxResults: 0 }, dir),
    /--max-results/,
  );
  await assert.rejects(
    grantLocalRead({ user: "alice", operation: "tabs.list", maxResults: 99999 }, dir),
    /--max-results/,
  );
  await assert.rejects(
    grantLocalRead({ user: "alice", operation: "tabs.list", ttlSeconds: -1 }, dir),
    /--ttl-seconds/,
  );
  assert.deepEqual(await loadUserGrants(dir), [], "nothing invalid was stored");
});

test("the store file is mode 600 and a malformed file fails closed", async (t) => {
  const dir = await tempDir(t);
  await grantLocalRead({ user: "alice", operation: "tabs.list" }, dir);
  if (process.platform !== "win32") {
    const mode = (await stat(userGrantsPath(dir))).mode & 0o777;
    assert.equal(mode, 0o600, `user-grants.json mode ${mode.toString(8)}, want 600`);
  }
  await chmod(userGrantsPath(dir), 0o644).catch(() => undefined);
  await grantLocalRead({ user: "alice", operation: "history.search" }, dir);
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(userGrantsPath(dir))).mode & 0o777,
      0o600,
      "rewrite re-tightens to 600",
    );
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(userGrantsPath(dir), "not json{", "utf8");
  assert.deepEqual(await loadUserGrants(dir), []);
  assert.equal(
    (await checkLocalReadGrant({ user: "alice", operation: "tabs.list" }, dir)).ok,
    false,
  );
  assert.match(
    await readFile(userGrantsPath(dir), "utf8"),
    /not json/,
    "load does not rewrite the file",
  );
});

test("operation list and default caller resolution", () => {
  assert.equal(isLocalReadOperation("savedSites.list"), true);
  assert.equal(isLocalReadOperation("history.delete"), false);
  assert.equal(isLocalReadOperation(42), false);
  assert.equal(resolveGrantUser({}), "local");
  assert.equal(resolveGrantUser({ GRAFT_USER: "alice" }), "alice");
  assert.equal(resolveGrantUser({ GRAFT_GRANT_USER: "bob", GRAFT_USER: "alice" }), "bob");
  assert.equal(resolveGrantUser({ GRAFT_GRANT_USER: "  " }), "local");
});
