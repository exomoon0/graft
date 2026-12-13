// Native file open: path validation, per-platform opener argv (execFile, no shell), and the
// daemon's workspace.open handler against a fake runner - nothing is actually opened.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileOpenerFor, openLocalFile } from "../dist/os-bridges.js";
import { sendWorkspaceOpen } from "../dist/workspace-file-command.js";

const TRICKY = "a b $(touch pwned) `tick` 'q' &semi;.ts";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "graft-open-"));
  const file = join(directory, TRICKY);
  await writeFile(file, "hello\n");
  const subdir = join(directory, "subdir");
  await mkdir(subdir);
  return { directory, file: await realpath(file), subdir };
}

test("the opener command is an argv array per platform, with the path as one literal argument", () => {
  const path = "/w/" + TRICKY;
  assert.deepEqual(fileOpenerFor("darwin", path), { file: "open", args: [path] });
  assert.deepEqual(fileOpenerFor("linux", path), { file: "xdg-open", args: [path] });
  assert.deepEqual(fileOpenerFor("win32", path), {
    file: "cmd",
    args: ["/c", "start", "", path],
  });
});

test("openLocalFile opens an existing file and passes spaces and shell metachars literally", async () => {
  const { directory, file } = await fixture();
  try {
    const calls = [];
    const run = async (f, args) => (calls.push([f, args]), { code: 0, stdout: "" });
    const result = await openLocalFile(TRICKY, { baseDir: directory, platform: "linux", run });
    assert.equal(result.opened, true);
    assert.equal(result.path, file);
    assert.deepEqual(calls, [["xdg-open", [file]]]);
    const absolute = await openLocalFile(file, { platform: "darwin", run });
    assert.equal(absolute.opened, true);
    assert.deepEqual(calls[1], ["open", [file]]);
    const windows = await openLocalFile(file, { platform: "win32", run });
    assert.equal(windows.opened, true);
    assert.deepEqual(calls[2], ["cmd", ["/c", "start", "", file]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("openLocalFile refuses a missing file, a directory, NUL and empty paths without spawning", async () => {
  const { directory, subdir } = await fixture();
  try {
    const calls = [];
    const run = async (f, args) => (calls.push([f, args]), { code: 0, stdout: "" });
    assert.match(
      (await openLocalFile("missing.ts", { baseDir: directory, run })).reason,
      /No such file/,
    );
    assert.match((await openLocalFile(subdir, { run })).reason, /Not a file/);
    assert.equal((await openLocalFile("a\0b.ts", { baseDir: directory, run })).opened, false);
    assert.equal((await openLocalFile("", { baseDir: directory, run })).opened, false);
    assert.equal((await openLocalFile(42, { baseDir: directory, run })).opened, false);
    assert.equal(calls.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("openLocalFile surfaces a failing or missing opener as a clean reason", async () => {
  const { directory, file } = await fixture();
  try {
    const failed = await openLocalFile(file, {
      platform: "linux",
      run: async () => ({ code: 127, stdout: "" }),
    });
    assert.equal(failed.opened, false);
    assert.match(failed.reason, /xdg-open exited 127/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function fakeSocket() {
  return {
    readyState: 1,
    sent: [],
    send(data) {
      this.sent.push(String(data));
    },
    close() {},
  };
}

test("the workspace.open handler completes with the canonical path and one literal argv", async () => {
  const { directory, file } = await fixture();
  try {
    const calls = [];
    const run = async (f, args) => (calls.push([f, args]), { code: 0, stdout: "" });
    const socket = fakeSocket();
    const service = { getChat: () => ({ workingDirectory: directory }) };
    const requestId = randomUUID();
    await sendWorkspaceOpen(
      socket,
      service,
      {
        kind: "command",
        requestId,
        operation: "workspace.open",
        payload: { chatId: randomUUID(), path: TRICKY },
      },
      run,
    );
    assert.deepEqual(calls, [["xdg-open", [file]]]);
    const reply = JSON.parse(socket.sent[0]);
    assert.equal(reply.kind, "command.completed");
    assert.equal(reply.operation, "workspace.open");
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(reply.result, { kind: "workspace.opened", path: file });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the workspace.open handler rejects a missing file and an unknown chat without spawning", async () => {
  const { directory } = await fixture();
  try {
    const calls = [];
    const run = async (f, args) => (calls.push([f, args]), { code: 0, stdout: "" });
    const socket = fakeSocket();
    const service = { getChat: () => ({ workingDirectory: directory }) };
    await assert.rejects(
      sendWorkspaceOpen(
        socket,
        service,
        {
          kind: "command",
          requestId: randomUUID(),
          operation: "workspace.open",
          payload: { chatId: randomUUID(), path: "missing.ts" },
        },
        run,
      ),
      /No such file/,
    );
    await assert.rejects(
      sendWorkspaceOpen(
        fakeSocket(),
        { getChat: () => undefined },
        {
          kind: "command",
          requestId: randomUUID(),
          operation: "workspace.open",
          payload: { chatId: randomUUID(), path: "x.ts" },
        },
        run,
      ),
      /Chat not found/,
    );
    assert.equal(calls.length, 0);
    assert.equal(socket.sent.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
