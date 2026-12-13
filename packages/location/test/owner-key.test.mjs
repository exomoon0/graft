import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureOwnerKey, ownerKeyPath, ownerKeyStatus } from "../dist/index.js";

const posix = process.platform !== "win32";
const modeOf = (path) => lstatSync(path).mode & 0o777;

test(
  "the owner key is created 0600 in a 0700 directory and is stable across restarts",
  { skip: !posix },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "graft-owner-key-"));
    const dir = join(root, "data");
    try {
      const key = await ensureOwnerKey(dir);
      assert.match(key, /^[0-9a-f]{64}$/);
      assert.equal(modeOf(dir), 0o700);
      assert.equal(modeOf(ownerKeyPath(dir)), 0o600);
      assert.equal(readFileSync(ownerKeyPath(dir), "utf8").trim(), key);
      assert.equal(await ensureOwnerKey(dir), key, "second startup reuses the same key");
      assert.deepEqual(await ownerKeyStatus(dir), { present: true, ok: true, mode: 0o600 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "a loose owner key we own is tightened to 0600 and reported until fixed",
  { skip: !posix },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "graft-owner-key-"));
    const dir = join(root, "data");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(ownerKeyPath(dir), `${"a".repeat(64)}\n`, { mode: 0o644 });
      chmodSync(ownerKeyPath(dir), 0o644);
      chmodSync(dir, 0o755);
      const before = await ownerKeyStatus(dir);
      assert.equal(before.ok, false);
      assert.match(before.problem, /readable by others/);
      const key = await ensureOwnerKey(dir);
      assert.equal(key, "a".repeat(64), "tightening never rotates the key");
      assert.equal(modeOf(ownerKeyPath(dir)), 0o600);
      assert.equal(modeOf(dir), 0o700);
      assert.equal((await ownerKeyStatus(dir)).ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "a symlinked or malformed owner key is refused and left unchanged",
  { skip: !posix },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "graft-owner-key-"));
    const dir = join(root, "data");
    const target = join(root, "target.txt");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(target, "secret\n", { mode: 0o600 });
      symlinkSync(target, ownerKeyPath(dir));
      await assert.rejects(ensureOwnerKey(dir), /owner key is not a regular file/);
      assert.equal(readFileSync(target, "utf8"), "secret\n", "the link target is untouched");

      rmSync(ownerKeyPath(dir));
      writeFileSync(ownerKeyPath(dir), "not-a-key\n", { mode: 0o600 });
      await assert.rejects(ensureOwnerKey(dir), /owner key is malformed/);
      assert.equal(readFileSync(ownerKeyPath(dir), "utf8"), "not-a-key\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a missing owner key is reported, not invented, by status", { skip: !posix }, async () => {
  const root = mkdtempSync(join(tmpdir(), "graft-owner-key-"));
  try {
    assert.deepEqual(await ownerKeyStatus(root), {
      present: false,
      ok: false,
      problem: "no owner key",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
