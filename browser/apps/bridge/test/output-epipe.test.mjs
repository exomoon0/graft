// Bridge CLI output: a closed pipe (`| head`, `| jq`, Windows included) must never crash
// the process or change its exit path — EPIPE from a write or its callback is ignored.
// Pure unit test: process.stdout/stderr writes are stubbed, no browser is launched.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { out, printError } from "../dist/output.js";

function withStubbedStreams(run) {
  const realOut = process.stdout;
  const realErr = process.stderr;
  const fakeOut = new EventEmitter();
  const fakeErr = new EventEmitter();
  Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
  Object.defineProperty(process, "stderr", { value: fakeErr, configurable: true });
  try {
    return run(fakeOut, fakeErr);
  } finally {
    Object.defineProperty(process, "stdout", { value: realOut, configurable: true });
    Object.defineProperty(process, "stderr", { value: realErr, configurable: true });
  }
}

const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

test("out() ignores a synchronous EPIPE throw and a callback EPIPE", () => {
  withStubbedStreams((stdout) => {
    stdout.write = () => {
      throw epipe();
    };
    assert.doesNotThrow(() => out("hello"));
    stdout.write = (_chunk, cb) => cb(epipe());
    assert.doesNotThrow(() => out("hello"));
    // The stream 'error' listener the module installs swallows EPIPE instead of throwing.
    assert.doesNotThrow(() => stdout.emit("error", epipe()));
  });
});

test("out() still surfaces non-EPIPE write failures", () => {
  withStubbedStreams((stdout) => {
    stdout.write = () => {
      throw Object.assign(new Error("boom"), { code: "EINVAL" });
    };
    assert.throws(() => out("hello"), /boom/);
  });
});

test("printError() ignores EPIPE on stderr (Windows surfaces broken pipes there)", () => {
  withStubbedStreams((_stdout, stderr) => {
    stderr.write = () => {
      throw epipe();
    };
    assert.doesNotThrow(() => printError(new Error("nope")));
    stderr.write = (_chunk, cb) => cb(epipe());
    assert.doesNotThrow(() => printError("nope"));
  });
});
