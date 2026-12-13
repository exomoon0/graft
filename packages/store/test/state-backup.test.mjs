import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  backupStateFile,
  backupStateFiles,
  openChatStore,
  pruneStateBackups,
  STATE_BACKUPS_DIR,
} from "../dist/index.js";

const root = () => mkdtempSync(join(tmpdir(), "graft-backup-"));
const listBackups = (dir) => readdirSync(join(dir, STATE_BACKUPS_DIR)).sort();

test("a pre-migration backup copies the file at 0600 and reports its directory", () => {
  const dir = root();
  try {
    const file = join(dir, "graft.sqlite");
    writeFileSync(file, "state-v1");
    const backup = backupStateFile(file, {
      now: new Date("2026-12-13T01:02:03.000Z"),
      label: "v1-to-v2",
    });
    assert.ok(backup.endsWith("pre-migration-2026-12-13T01-02-03-000Z-v1-to-v2"));
    const copy = join(backup, "graft.sqlite");
    assert.equal(readFileSync(copy, "utf8"), "state-v1");
    if (process.platform !== "win32") assert.equal(lstatSync(copy).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation keeps only the newest three backups", () => {
  const dir = root();
  try {
    const file = join(dir, "state.json");
    for (let day = 1; day <= 5; day += 1) {
      writeFileSync(file, `v${day}`);
      backupStateFile(file, { now: new Date(`2026-12-0${day}T00:00:00.000Z`) });
    }
    const kept = listBackups(dir);
    assert.equal(kept.length, 3);
    assert.deepEqual(
      kept.map((name) => readFileSync(join(dir, STATE_BACKUPS_DIR, name, "state.json"), "utf8")),
      ["v3", "v4", "v5"],
    );
    // An explicit prune to one leaves the newest only.
    writeFileSync(file, "v6");
    backupStateFile(file, { now: new Date("2026-12-06T00:00:00.000Z"), keep: 1 });
    assert.equal(listBackups(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no existing file means no backup directory is created", () => {
  const dir = root();
  try {
    assert.equal(backupStateFile(join(dir, "missing.sqlite")), undefined);
    assert.equal(existsSync(join(dir, STATE_BACKUPS_DIR)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multiple files land in one backup directory", () => {
  const dir = root();
  try {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    const backup = backupStateFiles([a, b, join(dir, "gone.json")], join(dir, STATE_BACKUPS_DIR), {
      now: new Date("2026-12-13T00:00:00.000Z"),
      label: "settings",
    });
    assert.deepEqual(readdirSync(backup).sort(), ["a.json", "b.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opening an older-schema store backs it up before migrating; a current one does not", () => {
  const dir = root();
  let store;
  try {
    // A schema-3 database on disk, as an older daemon would have left it.
    const db = new Database(join(dir, "graft.sqlite"));
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '2026-09-01'), (2, '2026-09-02'), (3, '2026-09-03');
      CREATE TABLE chats (chat_id TEXT PRIMARY KEY);
      INSERT INTO chats VALUES ('sender');
      CREATE TABLE thread_forks (
        sender_chat_id TEXT NOT NULL REFERENCES chats(chat_id),
        idempotency_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        source_chat_id TEXT NOT NULL REFERENCES chats(chat_id),
        source_entry_id TEXT NOT NULL,
        target_chat_id TEXT NOT NULL UNIQUE REFERENCES chats(chat_id),
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'uncertain')),
        pi_session_id TEXT,
        pi_session_file TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_error TEXT,
        PRIMARY KEY (sender_chat_id, idempotency_key)
      );
    `);
    db.close();
    store = openChatStore(dir);
    const backups = listBackups(dir);
    assert.equal(backups.length, 1);
    assert.match(backups[0], /-v3-to-v15$/);
    assert.ok(existsSync(join(dir, STATE_BACKUPS_DIR, backups[0], "graft.sqlite")));
    store.close();
    store = undefined;
    // Already current: reopening adds no further backup.
    store = openChatStore(dir);
    assert.equal(listBackups(dir).length, 1);
    pruneStateBackups(join(dir, STATE_BACKUPS_DIR), 3);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
