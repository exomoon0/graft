/* global AbortController */
// graft stream: NDJSON on stdout only, --op polling with dedupe, --ws over page.streams cells,
// --since filtering, usage exits and a clean stop. The browser and the mapped call are stubs,
// so nothing here opens Chrome.
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import {
  formatOpEvent,
  formatWsEvent,
  isStreamedWsFrame,
  ndjsonLine,
  opEvents,
  parseStreamArgs,
  runStream,
  streamItemKey,
  wsListCell,
  wsResolveCell,
} from "../dist/stream-cmd.js";

const args = (argv) => parseArgs(argv);

function harness(overrides = {}) {
  const io = { stdout: "", stderr: "" };
  const controller = new AbortController();
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    now: () => Date.parse("2026-01-02T03:04:05.000Z"),
    signal: controller.signal,
    sleep: async () => undefined,
    ...overrides,
  };
  return { io, deps, controller };
}

test("parses --op and --ws forms, interval seconds and --since", () => {
  const op = parseStreamArgs(args(["substack.com", "--op", "listInbox", "--interval", "2.5"]));
  assert.equal(op.site, "substack.com");
  assert.equal(op.operation, "listInbox");
  assert.equal(op.intervalMs, 2500);
  const ws = parseStreamArgs(
    args(["https://example.com/x", "--ws", "wss://", "--since", "2026-01-01T00:00:00Z"]),
  );
  assert.equal(ws.site, "example.com");
  assert.equal(ws.wsPattern, "wss://");
  assert.equal(ws.sinceMs, Date.parse("2026-01-01T00:00:00Z"));
});

test("usage errors: both or neither stream, bad interval and bad --since", () => {
  assert.throws(
    () => parseStreamArgs(args(["a.com", "--op", "x", "--ws", "y"])),
    /only one of --op or --ws/,
  );
  assert.throws(() => parseStreamArgs(args(["a.com"])), /--op <operation> or --ws/);
  assert.throws(
    () => parseStreamArgs(args(["a.com", "--op", "x", "--interval", "0"])),
    /positive number of seconds/,
  );
  assert.throws(
    () => parseStreamArgs(args(["a.com", "--ws", "w", "--since", "whenever"])),
    /not an ISO time/,
  );
  assert.throws(() => parseStreamArgs(args([])), /Usage: graft stream/);
});

test("NDJSON lines: one line, trailing newline, parsed fields, embedded newlines escaped", () => {
  const frame = {
    seq: 3,
    at: Date.parse("2026-01-02T03:04:05.000Z"),
    url: "wss://example.com/socket",
    kind: "ws",
    direction: "received",
    data: "a\nb",
    json: { price: 42 },
    stream: "s1",
  };
  const line = formatWsEvent(frame, "example.com", 0);
  assert.equal(line.split("\n").length, 2);
  assert.ok(line.endsWith("\n"));
  const parsed = JSON.parse(line);
  assert.equal(parsed.ts, "2026-01-02T03:04:05.000Z");
  assert.equal(parsed.site, "example.com");
  assert.equal(parsed.kind, "ws");
  assert.equal(parsed.seq, 3);
  assert.deepEqual(parsed.data, { price: 42 });
  const opLine = formatOpEvent("shop.test", "listItems", { id: 1 }, frame.at);
  assert.deepEqual(JSON.parse(opLine), {
    ts: "2026-01-02T03:04:05.000Z",
    site: "shop.test",
    kind: "op",
    op: "listItems",
    data: { id: 1 },
  });
  assert.equal(ndjsonLine({ a: 1 }), '{"a":1}\n');
});

test("--ws filtering keeps received frames matching the pattern at/after --since only", () => {
  const base = { kind: "ws", direction: "received", url: "wss://a.com/s", at: 100 };
  assert.equal(isStreamedWsFrame(base, "a.com", undefined), true);
  assert.equal(isStreamedWsFrame(base, "other", undefined), false);
  assert.equal(isStreamedWsFrame(base, undefined, 100), true);
  assert.equal(isStreamedWsFrame(base, undefined, 101), false);
  assert.equal(isStreamedWsFrame({ ...base, direction: "sent" }, undefined, undefined), false);
  assert.equal(isStreamedWsFrame({ ...base, kind: "sse" }, undefined, undefined), false);
});

test("--op polls, emits each new item once, and stops cleanly on abort", async () => {
  const pages = [[{ id: 1 }], [{ id: 1 }, { id: 2 }], [{ id: 1 }, { id: 2 }]];
  let calls = 0;
  const asserted = [];
  const { io, deps, controller } = harness({
    assertReadOperation: async (site, op) => asserted.push([site, op]),
    callOperation: async () => {
      const page = pages[Math.min(calls, pages.length - 1)];
      calls++;
      if (calls >= 3) controller.abort();
      return page;
    },
  });
  const code = await runStream(args(["shop.test", "--op", "listItems"]), deps);
  assert.equal(code, 0);
  assert.deepEqual(asserted, [["shop.test", "listItems"]]);
  assert.equal(io.stderr, "");
  const lines = io.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.data.id),
    [1, 2],
  );
  assert.ok(lines.every((line) => line.kind === "op" && line.op === "listItems"));
});

test("--dedupe emits only brand-new ids across polls, even when fields change", async () => {
  assert.equal(streamItemKey({ id: 7, title: "a" }), "id:7");
  assert.equal(streamItemKey({ _id: "x" }), "id:x");
  assert.equal(streamItemKey({ title: "no id" }), JSON.stringify({ title: "no id" }));
  assert.equal(parseStreamArgs(args(["a.com", "--op", "list", "--dedupe"])).dedupe, true);

  const pages = [
    [{ id: 1, v: "a" }],
    [
      { id: 1, v: "changed" },
      { id: 2, v: "b" },
    ],
    [
      { id: 1, v: "changed again" },
      { id: 2, v: "b" },
      { id: 3, v: "c" },
    ],
  ];
  let calls = 0;
  const { io, deps, controller } = harness({
    assertReadOperation: async () => undefined,
    callOperation: async () => {
      const page = pages[Math.min(calls, pages.length - 1)];
      calls++;
      if (calls >= 3) controller.abort();
      return page;
    },
  });
  assert.equal(await runStream(args(["shop.test", "--op", "listItems", "--dedupe"]), deps), 0);
  const lines = io.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((l) => [l.data.id, l.data.v]),
    [
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ],
  );
});

test("--op refuses a write operation before any stdout", async () => {
  const { io, deps } = harness({
    assertReadOperation: async () => {
      throw new Error("sendMessage on x.test is not a read operation");
    },
    callOperation: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(await runStream(args(["x.test", "--op", "sendMessage"]), deps), 1);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /not a read operation/);
});

test("--op with an unknown operation fails fast: exit 1 on attempt 1, zero calls, zero retries", async () => {
  let calls = 0;
  const { io, deps } = harness({
    assertReadOperation: async () => {
      throw new Error("shop.test has no operation nope. See its operations: graft sites");
    },
    callOperation: async () => {
      calls++;
      return [];
    },
  });
  const code = await runStream(args(["shop.test", "--op", "nope"]), deps);
  assert.equal(code, 1);
  assert.equal(calls, 0, "the operation is never called");
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /has no operation nope/);
  assert.ok(!io.stderr.includes("(retrying)"), "no retry loop for a name that does not exist");
});

test("--ws resolves a tab, streams buffered then live frames, and stops the tap", async () => {
  const at0 = Date.parse("2026-01-01T00:00:00.000Z");
  const batches = [
    [
      {
        seq: 1,
        at: at0 - 1000,
        url: "wss://a.com/s",
        kind: "ws",
        direction: "received",
        data: "old",
      },
      {
        seq: 2,
        at: at0 + 1000,
        url: "wss://a.com/s",
        kind: "ws",
        direction: "received",
        json: { n: 1 },
      },
      { seq: 3, at: at0 + 2000, url: "wss://a.com/s", kind: "ws", direction: "sent", data: "out" },
    ],
    [
      {
        seq: 4,
        at: at0 + 3000,
        url: "wss://a.com/s",
        kind: "ws",
        direction: "received",
        data: "live",
      },
    ],
  ];
  let lists = 0;
  const cells = [];
  const { io, deps, controller } = harness({
    runCell: async (code) => {
      cells.push(code);
      if (code.includes("browser.tabs()")) return 7;
      if (code.includes("streams.start")) return true;
      if (code.includes("streams.stop")) return true;
      if (code.includes("streams.list")) {
        assert.ok(code.includes("browser.tab(7)"));
        const batch = batches[Math.min(lists, batches.length - 1)];
        lists++;
        if (lists >= 2) controller.abort();
        return batch;
      }
      throw new Error(`unexpected cell: ${code}`);
    },
  });
  const code = await runStream(
    args(["a.com", "--ws", "wss://a.com", "--since", "2026-01-01T00:00:00.000Z"]),
    deps,
  );
  assert.equal(code, 0);
  assert.equal(io.stderr, "");
  const lines = io.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.data),
    [{ n: 1 }, "live"],
  );
  assert.ok(cells.some((cell) => cell === wsResolveCell("a.com")));
  assert.ok(cells.some((cell) => cell.includes("streams.stop()")));
  assert.ok(wsListCell(7, 3, 1000).includes("waitFor({since: 3}, 1000)"));
});

test("--ws with no open tab for the site fails on stderr, stdout stays empty", async () => {
  const { io, deps } = harness({ runCell: async () => null });
  assert.equal(await runStream(args(["nope.test", "--ws", "wss://"]), deps), 1);
  assert.equal(io.stdout, "");
  assert.match(io.stderr, /no open tab for nope\.test/);
});

test("usage failure exits 2 with stdout empty; help exits 0 on stdout", async () => {
  const bad = harness();
  assert.equal(await runStream(args(["a.com", "--op", "x", "--ws", "y"]), bad.deps), 2);
  assert.equal(bad.io.stdout, "");
  const help = harness();
  assert.equal(await runStream(args(["--help"]), help.deps), 0);
  assert.match(help.io.stdout, /Usage: graft stream/);
  assert.equal(help.io.stderr, "");
});

test("opEvents picks the items array out of an object answer", () => {
  assert.deepEqual(opEvents([1, 2]), [1, 2]);
  assert.deepEqual(opEvents({ total: 1, items: [{ id: 1 }] }), [{ id: 1 }]);
  assert.deepEqual(opEvents({ id: 1 }), [{ id: 1 }]);
});
