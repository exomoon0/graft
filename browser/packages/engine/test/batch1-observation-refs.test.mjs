// Refs come from a monotonic per-tab counter, so an id printed by an older read can never be
// recycled onto a different element after a re-render. Scoped reads keep their own maps, and a
// read's snapshot stays valid for that target until the page navigates.
import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome = {
  runtime: { id: "x", onInstalled: { addListener() {} } },
  tabs: { get: async () => ({}), onRemoved: { addListener() {} } },
  debugger: { onEvent: { addListener() {} }, onDetach: { addListener() {} } },
};

const { createSemanticNodes, browserObservationRefs } =
  await import("../dist/native-browser-observation.js");
const { attachClickables } = await import("../dist/observe/view.js");
const registry = await import("../dist/native-browser-snapshot-registry.js");
const markers = await import("../dist/observe/own-markers.js");

function axNode(backendNodeId, role, name, extra = {}) {
  return {
    nodeId: String(backendNodeId),
    parentId: "0",
    backendDOMNodeId: backendNodeId,
    role: { value: role },
    name: { value: name },
    ...extra,
  };
}

const page = [
  axNode(1, "button", "Save changes"),
  axNode(2, "button", "Cancel"),
  axNode(3, "link", "Help"),
];

test("a remounted control gets a new ref and an old id is never recycled onto it", () => {
  const first = createSemanticNodes(page);
  assert.deepEqual(
    first.nodes.map((node) => node.ref),
    ["e0", "e1", "e2"],
  );
  // The page replaced Save's node (backend id 1 → 21) and kept its words and position.
  const remounted = [axNode(21, "button", "Save changes"), page[1], page[2]];
  const second = createSemanticNodes(
    remounted,
    {},
    { signatures: first.signatures, refs: first.refs },
  );
  // Unchanged Cancel and Help keep e1/e2; the remounted Save gets the next fresh id e3.
  assert.deepEqual(
    second.nodes.map((node) => node.ref),
    ["e3", "e1", "e2"],
  );
  assert.equal(second.refs.has("e0"), false);
  assert.equal(second.refs.get("e3").backendNodeId, 21);
  assert.equal(second.replaced.size, 0);
  assert.equal(second.allocateRef(), "e4");
});

test("a renamed control keeps its ref because it is the same DOM node", () => {
  const first = createSemanticNodes([axNode(1, "button", "Save")]);
  const second = createSemanticNodes(
    [axNode(1, "button", "Save draft")],
    {},
    {
      signatures: first.signatures,
      refs: first.refs,
    },
  );
  assert.equal(second.nodes[0].ref, "e0");
  assert.equal(second.refs.get("e0").name, "Save draft");
  assert.equal(second.signatures.has("button::Save::0"), false);
  assert.equal(second.signatures.get("button::Save draft::0"), "e0");
});

test("scoped reads and replaced refs are kept beside the full tree's", () => {
  assert.ok(browserObservationRefs.refs instanceof Map);
  assert.ok(browserObservationRefs.scopedRefs instanceof Map);
  assert.ok(browserObservationRefs.replacedRefs instanceof Map);
  assert.ok(browserObservationRefs.latestSnapshots instanceof Map);
});

test("a snapshot is valid only for the target that read it, until it is unregistered", () => {
  const key = "chat/tab";
  registry.registerSnapshot(key, "snap-1");
  registry.registerSnapshot(key, "snap-2");
  assert.equal(registry.isSnapshotValid(key, "snap-1"), true);
  assert.equal(registry.isSnapshotValid(key, "snap-2"), true);
  assert.equal(registry.isSnapshotValid("other/tab", "snap-1"), false);
  registry.unregisterSnapshot(key, "snap-1");
  assert.equal(registry.isSnapshotValid(key, "snap-1"), false);
  registry.forgetSnapshots(key);
  assert.equal(registry.isSnapshotValid(key, "snap-2"), false);
});

test("only the last eight reads of a target stay valid", () => {
  const key = "chat/many";
  for (let index = 0; index < 10; index++) registry.registerSnapshot(key, `snap-${index}`);
  assert.equal(registry.isSnapshotValid(key, "snap-0"), false);
  assert.equal(registry.isSnapshotValid(key, "snap-1"), false);
  assert.equal(registry.isSnapshotValid(key, "snap-2"), true);
  assert.equal(registry.isSnapshotValid(key, "snap-9"), true);
  registry.forgetSnapshots(key);
});

test("a scrolling panel and a canvas get their own roles beside ordinary clickables", () => {
  const semantic = {
    refs: new Map([["e0", { backendNodeId: 9, role: "button", name: "Go" }]]),
    nodes: [{ ref: "e0", backendNodeId: 9, role: "button", name: "Go" }],
  };
  attachClickables(semantic, [
    { backendNodeId: 10, text: "Activity", kind: "scrollable" },
    { backendNodeId: 11, text: "canvas 300x150", kind: "canvas" },
    { backendNodeId: 12, text: "Sign up" },
  ]);
  assert.deepEqual(
    semantic.nodes.slice(1).map((node) => [node.ref, node.role]),
    [
      ["e1", "scrollable"],
      ["e2", "canvas"],
      ["e3", "clickable"],
    ],
  );
});

test("engine overlay hosts are registered by backend id, per tab", () => {
  markers.registerOwnHost(4, 40);
  markers.registerOwnHost(4, 41);
  markers.registerOwnHost(5, 50);
  assert.deepEqual([...markers.ownHosts(4)].sort(), [40, 41]);
  assert.deepEqual([...markers.ownHosts(5)], [50]);
  markers.forgetOwnHosts(4);
  assert.equal(markers.ownHosts(4).size, 0);
  markers.forgetOwnHosts(5);
});

test("the overlay-host expression finds only the full-viewport fixed layer", async () => {
  const vm = await import("node:vm");
  const layer = {
    style: { position: "fixed", pointerEvents: "none", zIndex: "2147483647" },
  };
  const card = { style: { position: "fixed", pointerEvents: "auto", zIndex: "10" } };
  const context = {
    document: {
      documentElement: { children: [layer, card] },
      body: { children: [] },
    },
  };
  vm.createContext(context);
  const found = vm.runInContext(markers.ownOverlayHostsExpression(), context);
  assert.equal(found.length, 1);
  assert.equal(found[0], layer);
});
