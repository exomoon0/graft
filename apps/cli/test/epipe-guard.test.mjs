// `graft stream ... | head -n 3` and `graft sql ... | head` close stdout early: the
// command must exit 0 with no stack trace, never crash on EPIPE. Pure unit test with a
// fake stream and a fake exit, so no real pipe (and no browser) is involved.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  handleStreamError,
  installEpipeGuard,
  installGlobalEpipeGuard,
  isEpipeError,
} from "../dist/epipe-guard.js";

test("EPIPE is recognised; other errors are not swallowed", () => {
  assert.equal(isEpipeError(Object.assign(new Error("boom"), { code: "EPIPE" })), true);
  assert.equal(isEpipeError(Object.assign(new Error("boom"), { code: "ECONNRESET" })), false);
  assert.equal(isEpipeError(new Error("boom")), false);
  assert.equal(isEpipeError("EPIPE"), false);
  assert.equal(isEpipeError(null), false);
});

test("handleStreamError exits 0-shaped on EPIPE and leaves other errors alone", () => {
  let exits = 0;
  const exit = () => {
    exits++;
    throw new Error("process.exit called");
  };
  assert.equal(handleStreamError(new Error("nope"), exit), false);
  assert.equal(exits, 0);
  assert.throws(() => handleStreamError({ code: "EPIPE" }, exit), /process\.exit called/);
  assert.equal(exits, 1);
});

test("installEpipeGuard turns a stdout EPIPE into a clean exit and disposes", () => {
  const stream = new EventEmitter();
  let exits = 0;
  const dispose = installEpipeGuard(stream, () => {
    exits++;
  });
  stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.equal(exits, 1);
  // A non-EPIPE error is not swallowed into an exit.
  stream.emit("error", Object.assign(new Error("other"), { code: "EINVAL" }));
  assert.equal(exits, 1);
  dispose();
  assert.equal(stream.listenerCount("error"), 0);
  // With no listener left, EventEmitter throws the error itself (the pre-guard behaviour).
  assert.throws(() =>
    stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
  );
  assert.equal(exits, 1);
});

test("installGlobalEpipeGuard guards stdout and stderr (Windows pipes fail there too)", () => {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const realOut = process.stdout;
  const realErr = process.stderr;
  let exits = 0;
  Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
  Object.defineProperty(process, "stderr", { value: stderr, configurable: true });
  try {
    const dispose = installGlobalEpipeGuard(() => {
      exits++;
    });
    stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    assert.equal(exits, 1);
    stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    assert.equal(exits, 2);
    // A non-EPIPE error is not swallowed into an exit.
    stderr.emit("error", Object.assign(new Error("other"), { code: "EINVAL" }));
    assert.equal(exits, 2);
    dispose();
    assert.equal(stdout.listenerCount("error"), 0);
    assert.equal(stderr.listenerCount("error"), 0);
  } finally {
    Object.defineProperty(process, "stdout", { value: realOut, configurable: true });
    Object.defineProperty(process, "stderr", { value: realErr, configurable: true });
  }
});
