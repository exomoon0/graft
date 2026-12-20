// Reproducible local micro-benchmark for the runtime performance wave.
//
//   node benchmarks/runtime-perf.mjs --before <baseline-engine-dir> [--after <engine-dir>]
//
// <baseline-engine-dir> is any checkout of the engine package whose dist/ was built before the
// change (for example a worktree at origin/main); --after defaults to this checkout's engine
// package. Prints p50 latency for the event pump with no listeners and for the snapshot /
// action-directory scans, before and after.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "browser/packages/engine/package.json"));
const { parseHTML } = require("linkedom");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? path.resolve(process.argv[index + 1]) : fallback;
}
const afterDir = arg("after", path.join(root, "browser/packages/engine"));
const beforeDir = arg("before", afterDir);
const importFrom = (dir, file) => import(pathToFileURL(path.join(dir, file)).href);
const p50 = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const cpuMs = (fn) => {
  const before = process.cpuUsage();
  fn();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1_000;
};

// ---- Event pump: publish events for a tab with no event listener attached. ----
async function eventPumpP50(dir) {
  const { publishBrowserEvent } = await importFrom(dir, "dist/native-browser-events.js");
  const tabId = 9_700_001;
  const params = { requestId: "bench", response: { status: 200, url: "https://example.test/" } };
  for (let index = 0; index < 10; index += 1)
    for (let batch = 0; batch < 5_000; batch += 1)
      publishBrowserEvent(tabId, "Network.responseReceived", params);
  const samples = [];
  for (let sample = 0; sample < 21; sample += 1) {
    const elapsed = cpuMs(() => {
      for (let batch = 0; batch < 50_000; batch += 1)
        publishBrowserEvent(tabId, "Network.responseReceived", params);
    });
    samples.push((elapsed * 1_000) / 50_000);
  }
  return p50(samples);
}

// ---- Snapshot scan: the page-side expression readPageScan evaluates in the frame. ----
const style = (element, pseudo) => {
  const inline = element.getAttribute?.("style") ?? "";
  const cursor = /cursor\s*:\s*pointer/.test(inline);
  return {
    display: "block",
    visibility: "visible",
    opacity: "1",
    cursor: cursor ? "pointer" : "auto",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    content: pseudo ? "none" : "none",
  };
};

function fixtureHtml(count) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    rows.push(
      `<button aria-labelledby="shared-label" aria-owns="shared-owned">Button ${index}</button>` +
        `<div style="cursor:pointer" aria-labelledby="shared-label" aria-owns="shared-owned">Card ${index}</div>`,
    );
  }
  return (
    `<main><h1>Benchmark</h1><span id="shared-label">Shared action</span>` +
    `<span id="shared-owned">extra detail</span>${rows.join("")}</main>`
  );
}

function pageFixture(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const element of document.querySelectorAll("*")) {
    element.getBoundingClientRect = () => ({
      width: 100,
      height: 20,
      left: 0,
      top: 0,
      right: 100,
      bottom: 20,
      x: 0,
      y: 0,
    });
  }
  const context = vm.createContext({
    document,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    HTMLIFrameElement: class HTMLIFrameElement {},
    HTMLInputElement: class HTMLInputElement {},
    CSS: { escape: (value) => String(value) },
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: style,
  });
  return { document, context };
}

async function scanExpression(dir, context) {
  const { readPageScan } = await importFrom(dir, "dist/observe/scan.js");
  let expression = "";
  globalThis.chrome = {
    debugger: {
      sendCommand: async (_debuggee, method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (method === "Runtime.evaluate") {
          expression = params.expression;
          return { result: { value: vm.runInContext(params.expression, context) } };
        }
        return {};
      },
      attach: async () => undefined,
      detach: async () => undefined,
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
    tabs: { get: async (id) => ({ id, active: true }), onRemoved: { addListener() {} } },
    action: { setBadgeText: async () => undefined },
  };
  await readPageScan({ tabId: 1 });
  return expression;
}

async function snapshotScanP50(dir, html) {
  const { context } = pageFixture(html);
  const expression = await scanExpression(dir, context);
  for (let index = 0; index < 3; index += 1) vm.runInContext(expression, context);
  const samples = [];
  for (let index = 0; index < 11; index += 1) {
    const elapsed = cpuMs(() => {
      for (let run = 0; run < 5; run += 1) vm.runInContext(expression, context);
    });
    samples.push(elapsed / 5);
  }
  return p50(samples);
}

// ---- Action-directory scan: __pageControls mode 'list' with actions enabled. ----
async function directoryScanP50(dir, html) {
  const { browserControlsApi } = await importFrom(dir, "dist/code-api-controls.js");
  const start = browserControlsApi.indexOf("function __pageControls(");
  const end = browserControlsApi.indexOf("\n// Frames worth reading", start);
  const source = browserControlsApi.slice(start, end);
  const { document } = pageFixture(html);
  const run = new Function(
    "document",
    "getComputedStyle",
    "Event",
    `${source}; return (arg) => __pageControls(arg);`,
  )(document, style, class Event {});
  const arg = { mode: "list", query: "", actions: true, hidden: false, limit: 400 };
  for (let index = 0; index < 3; index += 1) run(arg);
  const samples = [];
  for (let index = 0; index < 11; index += 1) {
    const elapsed = cpuMs(() => {
      for (let repeat = 0; repeat < 30; repeat += 1) run(arg);
    });
    samples.push(elapsed / 30);
  }
  return p50(samples);
}

const controls = Array.from(
  { length: 150 },
  (_, index) =>
    `<button aria-labelledby="row-label">Action ${index}</button>` +
    `<a href="/item/${index}" aria-labelledby="row-label">Item ${index}</a>`,
).join("");
const scanHtml = fixtureHtml(120);
const directoryHtml = `<main><span id="row-label">Row action</span>${controls}</main>`;

const results = {
  event: [await eventPumpP50(beforeDir), await eventPumpP50(afterDir)],
  scan: [await snapshotScanP50(beforeDir, scanHtml), await snapshotScanP50(afterDir, scanHtml)],
  directory: [
    await directoryScanP50(beforeDir, directoryHtml),
    await directoryScanP50(afterDir, directoryHtml),
  ],
};

const rows = [
  ["event pump, no listeners (µs/publish)", results.event],
  ["snapshot scan, 120 shared-label controls (ms/scan)", results.scan],
  ["action-directory scan, 250 rows (ms/scan)", results.directory],
];
console.log(`before: ${beforeDir}`);
console.log(`after:  ${afterDir}`);
for (const [label, [before, after]] of rows) {
  console.log(
    `${label}: before ${before.toFixed(3)} | after ${after.toFixed(3)} | ${(before / after).toFixed(2)}x`,
  );
}
