// Small synchronous private-file helpers for daemon modules that keep runtime state on disk:
// directories are 0700, files 0600 unless a caller asks otherwise, and writes are atomic
// (write to a temp file in the same directory, then rename over the target).

import { createHash } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Create `path` (and parents) as a private directory, mode 0700. */
export function ensurePrivateDirSync(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Write `content` to `path` atomically with the given mode (default 0600). */
export function atomicWriteTextSync(path: string, content: string, mode = 0o600): void {
  ensurePrivateDirSync(dirname(path));
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode });
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file may never have been created; the original error matters.
    }
    throw error;
  }
}

/** Hex SHA-256 of a string or bytes. */
export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
