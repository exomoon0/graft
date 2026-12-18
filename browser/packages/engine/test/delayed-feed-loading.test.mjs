// A delayed feed behind an inert/aria-hidden main with no dialog is a loading timeline, not a
// modal-blocked or empty page. The read result carries loading:true and the scope note names the
// loading state; a real dialog still gets the dialog wording.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { browserDataApi } from "../dist/code-api-data.js";
import { browserReadApi } from "../dist/code-api-read.js";
import { createSemanticNodes } from "../dist/native-browser-observation.js";
import { buildSemanticTree } from "../dist/observe/tree.js";
import { renderCaptured } from "../dist/observe/view.js";
import { pageStateFlags } from "../dist/observe/page-state.js";
import { dialogPresent, loadingPresent, mainScopeNote } from "../dist/observe/usable-main.js";

const fixture = readFileSync(new URL("./fixtures/delayed-feed.html", import.meta.url), "utf8");

let seq = 0;
function el(role, name, children = [], extra = {}) {
  const nodeId = `n${++seq}`;
  const self = {
    nodeId,
    backendDOMNodeId: 2000 + seq,
    role: { value: role },
    name: { value: name },
  };
  if (extra.properties) self.properties = extra.properties;
  const flat = [self];
  for (const subtree of children) {
    const [head, ...rest] = subtree;
    flat.push({ ...head, parentId: nodeId }, ...rest);
  }
  return flat;
}
const prop = (name, value) => ({ name, value: { value } });

function treeFor(ax, flags = {}) {
  const shown = createSemanticNodes(ax).nodes;
  return buildSemanticTree({
    ax,
    shown,
    url: "https://feed.example.test/profile",
    clickables: [],
    offscreen: [],
    ...flags,
  });
}

test("the delayed-feed fixture has a loading timeline and no modal dialog", () => {
  assert.match(fixture, /aria-busy="true"/);
  assert.match(fixture, /role="progressbar"/);
  assert.match(fixture, /Loading timeline/);
  assert.match(fixture, /setTimeout/);
  assert.doesNotMatch(fixture, /<dialog\b/i);
  assert.doesNotMatch(fixture, /role="dialog"/i);
  const { document } = parseHTML(fixture);
  const flags = pageStateFlags(document);
  assert.equal(flags.loading, true, "the busy/progressbar fixture is loading");
  assert.equal(flags.dialog, false, "no dialog is open in the fixture");
});

test("inert main while loading is reported as a loading timeline, not a dialog", () => {
  const ax = el("RootWebArea", "Profile", [
    el("main", "", [el("progressbar", "Loading timeline")], {
      properties: [prop("inert", true), prop("busy", true)],
    }),
  ]);
  assert.equal(loadingPresent(ax), true);
  assert.equal(dialogPresent(ax), false);
  const tree = treeFor(ax, { loading: true, dialog: false });
  assert.equal(tree.loading, true);
  assert.match(tree.scopeNote, /still loading/i);
  assert.doesNotMatch(tree.scopeNote, /dialog/i);
  assert.match(tree.scopeNote, /wait/i);
  const view = renderCaptured({
    ax,
    shown: createSemanticNodes(ax).nodes,
    url: "https://feed.example.test/profile",
    clickables: [],
    offscreen: [],
    loading: true,
    dialog: false,
    truncated: false,
  });
  assert.match(view, /still loading/i);
  assert.doesNotMatch(view, /behind a dialog/i);
});

test("a real dialog still gets the dialog scope wording", () => {
  const ax = el("RootWebArea", "Settings", [
    el("main", "", [el("button", "Save")], { properties: [prop("inert", true)] }),
    el("dialog", "Confirm password", [el("textbox", "Password")]),
  ]);
  assert.equal(dialogPresent(ax), true);
  const tree = treeFor(ax, { loading: false, dialog: true });
  assert.equal(tree.scopeNote, "Scoped to body: main is inert or hidden behind a dialog");
});

test("a hidden main with neither loading nor dialog does not claim a dialog", () => {
  const note = mainScopeNote("body", true, [], { dialog: false, loading: false });
  assert.match(note, /hidden or inert/i);
  assert.doesNotMatch(note, /dialog/i);
});

test("loading state is carried in the semantic read result", async () => {
  const { BrowserExecutorResultSchema } = await import("@browserkit/protocol");
  const parsed = BrowserExecutorResultSchema.parse({
    kind: "semantic",
    source: "website",
    trust: "untrusted",
    target: {
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      browserRunId: "22222222-2222-4222-8222-222222222222",
      tabId: 7,
      tabIncarnation: "33333333-3333-4333-8333-333333333333",
    },
    documentEpoch: 1,
    snapshotId: "44444444-4444-4444-8444-444444444444",
    url: "https://feed.example.test/profile",
    nodes: [],
    truncated: false,
    loading: true,
    view: "Loading timeline",
  });
  assert.equal(parsed.kind, "semantic");
  assert.equal(parsed.loading, true);
});

test("page.read reports loading:true and a note for a delayed feed", async () => {
  const batch = {
    expand: { clicked: [], skipped: [] },
    wait: { settled: true },
    markdown: {
      markdown: "# Profile\n\nLoading timeline with enough placeholder text to avoid fallback.",
      partial: false,
      notes: [],
      chars: 74,
    },
    title: "Profile",
    url: "https://feed.example.test/profile",
    data: { notes: [], partial: false },
    probe: { rows: 0, scrollers: 0, frames: 0, bodyChars: 74, loading: true, shadows: [] },
  };
  const context = vm.createContext({
    URL,
    Date,
    Math,
    Promise,
    Error,
    String,
    JSON,
    setTimeout,
    clearTimeout,
    __key: () => "tab-feed",
    __tabs: new Map([["tab-feed", { url: batch.url }]]),
    __noteRead: () => undefined,
    __call: () => Promise.resolve(null),
    __shapePageData: async (_base, data) => data,
    __cleanMarkdownLinks: (markdown) => markdown,
    __challenges: async () => [],
    artifact: async () => null,
  });
  vm.runInContext(browserDataApi, context);
  vm.runInContext(browserReadApi, context);
  const base = {
    peek: async () => batch,
    summary: async () => "",
  };
  const result = await context.__pageRead(base, { tabId: 1 }, { expand: false, frames: false });
  assert.equal(result.loading, true);
  assert.ok(
    result.notes.some((note) => /still loading when read/.test(note)),
    JSON.stringify(result.notes),
  );
});
