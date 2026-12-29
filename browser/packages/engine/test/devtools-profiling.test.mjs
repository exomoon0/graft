// Unit tests for DevTools profiling helpers (Performance.getMetrics + CWV, bounded Tracing +
// error cleanup, HeapProfiler/Memory summary + capped redacted snapshot export).
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  buildBoundedHeapSnapshot,
  collectWebVitalsProbe,
  parsePerformanceMetrics,
  profilingApi,
  scrubProfileText,
  scrubProfileUrl,
  scrubProfileValue,
  serializeBoundedTrace,
  summarizeMemory,
  summarizeTraceEvents,
} from "../dist/code-api-profiling.js";

test("scrubProfileText, scrubProfileUrl, and scrubProfileValue redact secrets", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signaturepart";
  const text = `auth=Bearer supersecrettoken123 jwt=${jwt} api_key=abc123 sk-1234567890abcdefghijklmnop`;
  const cleaned = scrubProfileText(text);
  assert.ok(!cleaned.includes("supersecrettoken123"));
  assert.ok(!cleaned.includes(jwt));
  assert.ok(!cleaned.includes("abc123"));
  assert.ok(!cleaned.includes("sk-1234567890abcdefghijklmnop"));
  assert.match(cleaned, /\[redacted\]/);

  const url = scrubProfileUrl(
    "https://user:pass@example.com/app?token=secret&page=2&api_key=xyz#frag",
  );
  assert.ok(!url.includes("user:pass"));
  assert.ok(!url.includes("token=secret"));
  assert.ok(!url.includes("api_key=xyz"));
  assert.ok(!url.includes("#frag"));
  assert.ok(url.includes("page=2"));

  const nested = scrubProfileValue({
    authorization: "Bearer abcdefghijklmn",
    endpoint: "https://example.com/api?access_token=topsecret&ok=1",
    list: ["normal", { password: "pw", count: 3 }],
  });
  assert.equal(nested.authorization, "[redacted]");
  assert.ok(!nested.endpoint.includes("topsecret"));
  assert.ok(nested.endpoint.includes("ok=1"));
  assert.equal(nested.list[1].password, "[redacted]");
  assert.equal(nested.list[1].count, 3);
});

test("parsePerformanceMetrics filters non-finite values, caps entries, and builds summary", () => {
  const parsed = parsePerformanceMetrics(
    [
      { name: "JSHeapUsedSize", value: 10_485_760 },
      { name: "JSHeapTotalSize", value: 20_971_520 },
      { name: "Nodes", value: 420 },
      { name: "Documents", value: 2 },
      { name: "Frames", value: 3 },
      { name: "LayoutCount", value: 7 },
      { name: "RecalcStyleCount", value: 9 },
      { name: "TaskDuration", value: 0.12345 },
      { name: "ScriptDuration", value: 0.05678 },
      { name: "LayoutDuration", value: 0.01234 },
      { name: "BadValue", value: Number.NaN },
      { name: "InfValue", value: Number.POSITIVE_INFINITY },
    ],
    10,
  );
  assert.equal(parsed.truncated, false);
  assert.equal("BadValue" in parsed.metrics, false);
  assert.equal("InfValue" in parsed.metrics, false);
  assert.deepEqual(parsed.summary, {
    jsHeapUsedBytes: 10_485_760,
    jsHeapTotalBytes: 20_971_520,
    nodes: 420,
    documents: 2,
    frames: 3,
    layoutCount: 7,
    recalcStyleCount: 9,
    taskDurationMs: 123.45,
    scriptDurationMs: 56.78,
    layoutDurationMs: 12.34,
  });

  const capped = parsePerformanceMetrics(
    Array.from({ length: 15 }, (_, i) => ({ name: `M${i}`, value: i })),
    5,
  );
  assert.equal(capped.truncated, true);
  assert.equal(Object.keys(capped.metrics).length, 5);
});

test("collectWebVitalsProbe computes LCP, CLS, INP, TTFB, FCP, and navigation", () => {
  const entriesByType = {
    "largest-contentful-paint": [
      { startTime: 800, renderTime: 820 },
      { startTime: 1200, renderTime: 1245.67 },
    ],
    "layout-shift": [
      { value: 0.05, hadRecentInput: false },
      { value: 0.5, hadRecentInput: true },
      { value: 0.0234, hadRecentInput: false },
    ],
    event: [
      { interactionId: 0, duration: 999 },
      { interactionId: 1, duration: 84.3 },
      { interactionId: 2, duration: 132.7 },
    ],
    paint: [
      { name: "first-paint", startTime: 300 },
      { name: "first-contentful-paint", startTime: 412.34 },
    ],
    navigation: [
      {
        requestStart: 10,
        responseStart: 185.6,
        domContentLoadedEventEnd: 600.2,
        loadEventEnd: 1500.9,
        transferSize: 54321,
        type: "navigate",
        name: "https://example.com/home?token=abc",
      },
    ],
  };
  const ctx = {
    performance: {
      getEntriesByType: (type) => entriesByType[type] ?? [],
    },
  };
  const result = vm.runInNewContext(`(${collectWebVitalsProbe.toString()})()`, ctx);
  assert.deepEqual(
    { ...result.vitals },
    {
      lcp: 1245.7,
      cls: 0.0734,
      inp: 132.7,
      ttfb: 175.6,
      fcp: 412.3,
    },
  );
  assert.equal(result.navigation.domContentLoaded, 600);
  assert.equal(result.navigation.load, 1501);
  assert.equal(result.navigation.transferSize, 54321);
  assert.equal(result.navigation.type, "navigate");

  // Fallback to first-input when no event entries carry interactionId > 0.
  const fallback = vm.runInNewContext(`(${collectWebVitalsProbe.toString()})()`, {
    performance: {
      getEntriesByType: (type) => (type === "first-input" ? [{ duration: 48.2 }] : []),
    },
  });
  assert.equal(fallback.vitals.inp, 48.2);
  assert.equal(fallback.vitals.lcp, null);
  assert.equal(fallback.navigation, null);
});

test("summarizeTraceEvents ranks categories and returns redacted top long tasks", () => {
  const events = [
    { name: "Short", cat: "v8", dur: 10_000, ts: 1000 },
    {
      name: "EvaluateScript",
      cat: "devtools.timeline,v8",
      dur: 120_000,
      ts: 50_000,
      args: { data: { url: "https://example.com/app.js?token=secret123" } },
    },
    { name: "RunTask", cat: "devtools.timeline", dur: 75_500, ts: 200_000 },
    { name: "Layout", cat: "blink.user_timing", dur: 15_000, ts: 300_000 },
  ];
  const summary = summarizeTraceEvents(events, {
    thresholdMs: 50,
    topLongTasks: 5,
    scrub: scrubProfileText,
    scrubUrl: scrubProfileUrl,
  });
  assert.equal(summary.totalEvents, 4);
  assert.equal(summary.longTaskCount, 2);
  assert.equal(summary.maxLongTaskMs, 120);
  assert.equal(summary.totalLongTaskMs, 195.5);
  assert.equal(summary.longTasks[0].name, "EvaluateScript");
  assert.ok(!summary.longTasks[0].url.includes("secret123"));
  assert.equal(summary.topCategories[0].category, "devtools.timeline");
  assert.equal(summary.topCategories[0].count, 2);
});

test("serializeBoundedTrace caps JSON size and scrubs event args", () => {
  const events = Array.from({ length: 20 }, (_, i) => ({
    name: `Ev${i}`,
    cat: "devtools.timeline",
    dur: 60_000,
    ts: i * 1000,
    args: { data: { url: "https://example.com/s.js?api_key=mysecret" } },
  }));
  const bounded = serializeBoundedTrace(events, 512, scrubProfileValue);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.bytes <= 512);
  assert.ok(bounded.included < events.length);
  assert.ok(!bounded.json.includes("mysecret"));
  const parsed = JSON.parse(bounded.json);
  assert.equal(parsed.traceEvents.length, bounded.included);
});

test("buildBoundedHeapSnapshot caps bytes, tracks dropped chunks, and redacts secrets", () => {
  const built = buildBoundedHeapSnapshot(
    [
      '{"snapshot":{"meta":{}},"strings":["Bearer topsecrettoken99",',
      '"second-chunk-payload-that-pushes-over-cap",',
      '"third-chunk"]}',
    ],
    256,
    scrubProfileText,
  );
  assert.equal(built.redacted, true);
  assert.ok(!built.data.includes("topsecrettoken99"));
  assert.ok(built.data.includes("[redacted]"));
  assert.equal(built.truncated, false);

  const capped = buildBoundedHeapSnapshot(
    ["A".repeat(200), "B".repeat(200), "C".repeat(200)],
    300,
    scrubProfileText,
  );
  assert.equal(capped.truncated, true);
  assert.ok(capped.bytes <= 300);
  assert.equal(capped.chunks, 1);
  assert.equal(capped.droppedChunks, 2);
});

test("summarizeMemory calculates heap usage percentage and filters memory metrics", () => {
  const parsed = parsePerformanceMetrics([
    { name: "JSHeapUsedSize", value: 25_000_000 },
    { name: "JSHeapTotalSize", value: 50_000_000 },
    { name: "Nodes", value: 120 },
    { name: "ScriptDuration", value: 1.5 },
  ]);
  const summary = summarizeMemory(
    parsed,
    { documents: 1, nodes: 125, jsEventListeners: 14 },
    100_000_000,
  );
  assert.deepEqual(summary.heap, {
    usedBytes: 25_000_000,
    totalBytes: 50_000_000,
    limitBytes: 100_000_000,
    usedPct: 25,
  });
  assert.deepEqual(summary.dom, { documents: 1, nodes: 125, jsEventListeners: 14 });
  assert.equal(summary.metrics.JSHeapUsedSize, 25_000_000);
  assert.equal("ScriptDuration" in summary.metrics, false);
});

test("sandbox __profileTrace stops tracing and subscriptions on error and honors save:false", async () => {
  const sandbox = {
    console,
    Date,
    Promise,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    URL,
    RegExp,
    JSON,
  };
  vm.runInNewContext(profilingApi(), sandbox);

  const calls = [];
  let stoppedCount = 0;
  const listeners = new Map();
  const artifacts = new Map();
  const fakePage = {
    cdp: async (method) => {
      calls.push(method);
      if (method === "Tracing.end") listeners.get("Tracing.tracingComplete")?.({});
      return {};
    },
    onCdp: (event, handler) => {
      listeners.set(event, handler);
      return {
        ready: Promise.resolve(),
        stop: async () => {
          stoppedCount += 1;
        },
      };
    },
  };

  // Error during capture still runs Tracing.end and stops both subscriptions.
  await assert.rejects(
    () =>
      sandbox.__profileTrace(
        fakePage,
        async (name, data) => artifacts.set(name, data),
        async (ms) => {
          if (ms === 1000) throw new Error("boom");
        },
        { seconds: 1 },
      ),
    /boom/,
  );
  assert.ok(calls.includes("Tracing.start"));
  assert.ok(calls.includes("Tracing.end"));
  assert.equal(stoppedCount, 2);

  // save: false skips artifact write and returns long-task summary.
  calls.length = 0;
  stoppedCount = 0;
  const result = await sandbox.__profileTrace(
    {
      cdp: async (method) => {
        calls.push(method);
        if (method === "Tracing.start") {
          listeners.get("Tracing.dataCollected")?.({
            value: [
              { name: "BigWork", cat: "devtools.timeline", dur: 90_000, ts: 1000 },
              { name: "Tiny", cat: "v8", dur: 5_000, ts: 2000 },
            ],
          });
        }
        if (method === "Tracing.end") listeners.get("Tracing.tracingComplete")?.({});
        return {};
      },
      onCdp: (event, handler) => {
        listeners.set(event, handler);
        return {
          ready: Promise.resolve(),
          stop: async () => {
            stoppedCount += 1;
          },
        };
      },
    },
    async (name, data) => artifacts.set(name, data),
    async () => {},
    { seconds: 1, save: false },
  );
  assert.equal(result.saved, null);
  assert.equal(result.events, 2);
  assert.equal(result.summary.longTaskCount, 1);
  assert.equal(result.longTasks[0].name, "BigWork");
  assert.equal(artifacts.size, 0);
  assert.equal(stoppedCount, 2);
});

test("sandbox __profileMemory supports gc, snapshot capping, redaction, and cleanup on error", async () => {
  const sandbox = {
    console,
    Date,
    Promise,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    URL,
    RegExp,
    JSON,
  };
  vm.runInNewContext(profilingApi(), sandbox);

  const artifacts = new Map();
  let stopped = 0;
  let chunkHandler = null;
  const res = await sandbox.__profileMemory(
    {
      cdp: async (method) => {
        if (method === "Performance.getMetrics") {
          return {
            metrics: [
              { name: "JSHeapUsedSize", value: 12_000_000 },
              { name: "JSHeapTotalSize", value: 24_000_000 },
            ],
          };
        }
        if (method === "Memory.getDOMCounters") throw new Error("unsupported");
        if (method === "HeapProfiler.takeHeapSnapshot") {
          chunkHandler?.({ chunk: '{"strings":["sk-1234567890abcdefghijklmnop"]}' });
          chunkHandler?.({ chunk: "X".repeat(2048) });
        }
        return {};
      },
      evaluate: async () => 100_000_000,
      onCdp: (_event, handler) => {
        chunkHandler = handler;
        return {
          ready: Promise.resolve(),
          stop: async () => {
            stopped += 1;
          },
        };
      },
    },
    async (name, data) => artifacts.set(name, data),
    { gc: true, snapshot: true, maxBytes: 1024, out: "heaps/test.heapsnapshot" },
  );
  assert.equal(res.gcCollected, true);
  assert.equal(res.dom, null);
  assert.equal(res.heap.usedPct, 12);
  assert.equal(res.snapshot.saved, "heaps/test.heapsnapshot");
  assert.equal(res.snapshot.truncated, true);
  assert.equal(res.snapshot.redacted, true);
  assert.equal(stopped, 1);
  assert.ok(!artifacts.get("heaps/test.heapsnapshot").includes("sk-1234567890abcdefghijklmnop"));

  // Snapshot error still stops the chunk subscription.
  stopped = 0;
  await assert.rejects(
    () =>
      sandbox.__profileMemory(
        {
          cdp: async (method) => {
            if (method === "Performance.getMetrics") return { metrics: [] };
            if (method === "HeapProfiler.takeHeapSnapshot") throw new Error("snap failed");
            return {};
          },
          evaluate: async () => null,
          onCdp: () => ({
            ready: Promise.resolve(),
            stop: async () => {
              stopped += 1;
            },
          }),
        },
        async () => {},
        { snapshot: true },
      ),
    /snap failed/,
  );
  assert.equal(stopped, 1);
});

test("devtools surface and help expose profiling helpers", async () => {
  const { browserSurfaceApi } = await import("../dist/code-api-surface.js");
  assert.match(browserSurfaceApi, /__profilePerformance/);
  assert.match(browserSurfaceApi, /__profileTrace/);
  assert.match(browserSurfaceApi, /__profileMemory/);
  assert.match(browserSurfaceApi, /heapSnapshot:/);
  const { HELP_TOPICS } = await import("../dist/code-api-help.js");
  assert.match(HELP_TOPICS.devtools, /Core Web Vitals/);
  assert.match(HELP_TOPICS.devtools, /page\.memory/);
  assert.match(HELP_TOPICS.devtools, /page\.heapSnapshot/);
});
