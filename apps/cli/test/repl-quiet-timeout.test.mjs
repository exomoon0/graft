// `graft repl --quiet` keeps the cell's own console.log lines on stdout while dropping Graft's
// tips/receipts/closed_tabs notes; a cell with no --timeout still gets a bounded default.
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import {
  DEFAULT_REPL_TIMEOUT_MS,
  repl,
  replErrorMessage,
  replQuietText,
  replText,
} from "../dist/repl.js";

test("replQuietText keeps user console.log lines and drops Graft chatter", () => {
  const output = [
    "[tip] page.read() reads the whole page in one call",
    "[ok] click confirmed -> https://example.test/ 12 ms",
    "hello from the user",
    "[closed] closed by you (tab 3); no click ran",
    "closed_tabs: tab 4 (https://example.test/): unused. If you still need a tab",
    "Final observation unavailable: timeout",
    "Note: 2 tabs you opened were never used (1 https://a.test/, 2 https://b.test/); page.close()",
    "[user] keep this bracket line",
    "world",
  ].join("\n");
  assert.equal(
    replQuietText({ output }),
    "hello from the user\n[user] keep this bracket line\nworld",
  );
  assert.equal(replQuietText({ output: "[ok] only chatter\n" }), "");
  assert.equal(replQuietText({}), "");
});

test("replText still prints the log and then the value", () => {
  assert.equal(replText({ output: "hi\n", value: 2 }), "hi\n2");
  assert.equal(replText({ output: "only a log" }), "only a log");
});

async function capture(run) {
  const stdout = [];
  const stderr = [];
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  process.stdout.write = (chunk) => {
    stdout.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  try {
    const code = await run();
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

function fakeHost(cell, error) {
  const calls = { runCell: [], runInBrowser: [] };
  return {
    calls,
    async runCell(code, options) {
      calls.runCell.push({ code, options });
      if (error) throw error;
      return cell;
    },
    async runInBrowser(code, options) {
      calls.runInBrowser.push({ code, options });
      return undefined;
    },
  };
}

test("repl --quiet prints console.log stdout but hides Graft chatter", async () => {
  const host = fakeHost({
    output: "[tip] tip line\n[ok] click ok\nuser output\nclosed_tabs: tab 1\n",
    value: "user output",
  });
  const result = await capture(() => repl(host, parseArgs(["return 1", "--quiet"])));
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "user output\n");
  assert.equal(result.stderr, "");
  assert.equal(host.calls.runCell[0].options.timeoutMs, DEFAULT_REPL_TIMEOUT_MS);
});

test("repl without --timeout sends the default bounded timeout and adds a recovery hint on timeout", async () => {
  const error = Object.assign(
    new Error("TIMEOUT: browser code exceeded its deadline (last stage: evaluating)"),
    { output: "[ok] click ok\nuser log before timeout\n" },
  );
  const host = fakeHost(undefined, error);
  const result = await capture(() => repl(host, parseArgs(["return 1", "--quiet"])));
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "user log before timeout\n");
  assert.match(result.stderr, /exceeded its deadline/);
  assert.match(result.stderr, /cells default to 60s; pass --timeout/);
  assert.equal(host.calls.runCell[0].options.timeoutMs, 60_000);
  assert.equal(host.calls.runInBrowser.length, 1, "the timed-out session is cleaned up");
});

test("an explicit --timeout is honoured and its timeout hint asks for a larger value", async () => {
  const host = fakeHost(undefined, new Error("TIMEOUT: cell timed out"));
  const result = await capture(() =>
    repl(host, parseArgs(["return 1", "--timeout", "30", "--quiet"])),
  );
  assert.equal(result.code, 1);
  assert.equal(host.calls.runCell[0].options.timeoutMs, 30_000);
  assert.match(result.stderr, /pass a larger --timeout/);
  assert.equal(
    replErrorMessage(new Error("CODE_ERROR: boom"), false),
    "CODE_ERROR: boom",
    "non-timeout errors are not decorated",
  );
});
