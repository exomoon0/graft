// Protocol behaviour for closed shadow roots and chrome-extension:// overlays, with a fake CDP
// transport: piercing a closed shadow document, attaching an OOPIF session, resolving a point to
// the root viewport, dispatching a click, refusing a page click with no overlay, and the fixed
// eviction order. The companion fixture (extension-overlay.html) exercises the same path in real
// Chrome without any extension.
import assert from "node:assert/strict";
import test from "node:test";
import {
  elementText,
  flattenPiercedDocument,
  matchOverlayTargets,
  detectAutofillOverlay,
  evictionSteps,
} from "../dist/native-browser-overlay-shadow.js";
import {
  clickAutofillOverlayChoiceWith,
  clickExtensionOverlayWith,
  discoverOverlayFrames,
  evictAutofillOverlayWith,
  listAutofillOverlayChoicesWith,
  scanOverlay,
} from "../dist/native-browser-extension-overlay.js";

const attrs = (values) => Object.entries(values).flat();
const el = (id, tag, values = {}, children = []) => ({
  nodeType: 1,
  nodeName: tag.toUpperCase(),
  localName: tag,
  backendNodeId: id,
  attributes: attrs(values),
  children,
});
const shadow = (type, children) => ({
  nodeType: 11,
  nodeName: "#shadow-root",
  shadowRootType: type,
  children,
});
const withShadow = (host, type, children) => ({ ...host, shadowRoots: [shadow(type, children)] });
const doc = (children, frameId = "root", documentURL = "https://example.test/") => ({
  nodeType: 9,
  nodeName: "#document",
  frameId,
  documentURL,
  children,
});

function fakePort(handler) {
  return {
    calls: [],
    send(session, method, params = {}) {
      this.calls.push({ session, method, params });
      return Promise.resolve(handler(session, method, params, this.calls));
    },
  };
}

function rootRuntime(port, point = { x: 200, y: 220 }) {
  const clicked = [];
  return {
    runtime: {
      port,
      rootPoint: async () => point,
      click: async (at) => clicked.push(at),
      escape: async () => undefined,
      blur: async () => undefined,
    },
    clicked,
  };
}

const ROOT = [{ frameId: "root", url: "https://example.test/", extension: false }];

const CLOSED_MENU = doc([
  el(1, "html", {}, [
    el(2, "body", {}, [
      el(3, "input", { id: "password", type: "password" }),
      withShadow(el(4, "x-menu", { id: "manager" }), "closed", [
        el(10, "div", { role: "listbox" }, [
          el(11, "div", { role: "option", "aria-label": "Work account" }, []),
          el(12, "div", { role: "option", "aria-label": "Personal account" }, []),
        ]),
      ]),
    ]),
  ]),
]);

test("a pierced document exposes closed shadow nodes with real backend ids", () => {
  const nodes = flattenPiercedDocument(CLOSED_MENU, ROOT[0]);
  const option = nodes.find((node) => node.backendNodeId === 11);
  assert.ok(option, "the option inside the closed shadow root is parsed");
  assert.equal(option.closedShadow, true);
  assert.equal(option.closedShadowHost, 4, "the host is the element that owns the closed root");
  assert.deepEqual(option.ancestors, [1, 2, 4, 10]);
  for (const node of nodes)
    if (node.backendNodeId === 11 || node.backendNodeId === 12)
      node.text = elementText(node, `<div role="option">${node.attrs["aria-label"]}</div>`);
  const visible = matchOverlayTargets(nodes, { text: "Personal" });
  assert.deepEqual(
    visible.map((node) => node.backendNodeId),
    [12],
  );
});

test("element text comes from a label attribute or the element's own markup", () => {
  const nodes = flattenPiercedDocument(CLOSED_MENU, ROOT[0]);
  const option = nodes.find((node) => node.backendNodeId === 11);
  assert.equal(elementText(option, '<div role="option">Work account</div>'), "Work account");
  assert.equal(detectAutofillOverlay(nodes).present, true);
  assert.deepEqual(evictionSteps({ present: true, type: "closed-shadow" }), [
    "escape",
    "blur",
    "remove",
  ]);
});

test("an unattached chrome-extension:// iframe is attached and read as its own session", async () => {
  const port = fakePort((session, method) => {
    if (session === undefined && method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "root", url: "https://example.test/" } } };
    if (session === undefined && method === "Target.getTargets")
      return {
        targetInfos: [
          {
            targetId: "ext-target",
            type: "iframe",
            url: "chrome-extension://abc/menu.html",
            attached: false,
          },
          { targetId: "page-target", type: "page", url: "https://example.test/", attached: true },
        ],
      };
    if (session === undefined && method === "Target.attachToTarget")
      return { sessionId: "session-ext" };
    if (session === "session-ext" && method === "Page.getFrameTree")
      return {
        frameTree: {
          frame: { id: "ext-frame", url: "chrome-extension://abc/menu.html", parentId: "root" },
        },
      };
    return undefined;
  });
  const frames = await discoverOverlayFrames(port);
  assert.deepEqual(
    frames.map((frame) => [frame.frameId, frame.sessionId, frame.extension]),
    [
      ["root", undefined, false],
      ["ext-frame", "session-ext", true],
    ],
  );
  assert.ok(port.calls.some((call) => call.method === "Target.setAutoAttach"));
});

test("an already-attached extension session is used without attaching twice", async () => {
  const port = fakePort((session, method) => {
    if (session === undefined && method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "root", url: "https://example.test/" } } };
    if (session === undefined && method === "Target.getTargets") return { targetInfos: [] };
    if (session === "session-known" && method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "ext-frame", url: "chrome-extension://abc/menu.html" } } };
    if (method === "Target.attachToTarget") throw new Error("Already attached");
    return undefined;
  });
  const frames = await discoverOverlayFrames(port, [
    { targetId: "ext-target", sessionId: "session-known", url: "chrome-extension://abc/menu.html" },
  ]);
  assert.equal(frames.filter((frame) => frame.extension).length, 1);
  assert.equal(
    port.calls.some((call) => call.method === "Target.attachToTarget"),
    false,
  );
});

function overlayPort(state) {
  return fakePort((session, method, params) => {
    if (method === "DOM.getDocument")
      return { root: state.removed || state.escaped ? doc([el(2, "body", {})]) : CLOSED_MENU };
    if (method === "DOM.getOuterHTML") {
      if (params?.backendNodeId === 11)
        return { outerHTML: '<div role="option">Work account</div>' };
      if (params?.backendNodeId === 12)
        return { outerHTML: '<div role="option">Personal account</div>' };
      return { outerHTML: "<div>menu</div>" };
    }
    if (method === "DOM.getBoxModel")
      return { model: { border: [100, 200, 300, 200, 300, 240, 100, 240] } };
    if (method === "DOM.getNodeForLocation")
      return { backendNodeId: state.hit ?? 11, frameId: "root" };
    if (method === "DOM.resolveNode")
      return { object: { objectId: `node-${params?.backendNodeId}` } };
    if (method === "Runtime.callFunctionOn") return { result: { value: state.filled === true } };
    if (method === "DOM.pushNodesByBackendIdsToFrontend")
      return { nodeIds: [params?.backendNodeIds?.[0] ?? 0] };
    if (method === "DOM.removeNode") {
      state.removed = true;
      return {};
    }
    if (method === "DOM.getFrameOwner") return { backendNodeId: undefined };
    return undefined;
  });
}

test("a text target is clicked at its root-viewport point", async () => {
  const state = {};
  const port = overlayPort(state);
  const { runtime, clicked } = rootRuntime(port);
  const result = await clickExtensionOverlayWith(runtime, ROOT, { text: "Work account" });
  assert.equal(result.clicked, true);
  assert.equal(result.reason, undefined);
  assert.deepEqual(result.coordinates, { x: 200, y: 220 });
  assert.equal(result.overlay.type, "closed-shadow");
  assert.deepEqual(clicked, [{ x: 200, y: 220 }]);
});

test("an index picks the Nth overlay choice (0-based)", async () => {
  const state = { hit: 12 };
  const { runtime, clicked } = rootRuntime(overlayPort(state));
  const result = await clickExtensionOverlayWith(runtime, ROOT, { index: 1 });
  assert.equal(result.clicked, true);
  assert.equal(result.target.text, "Personal account");
  assert.equal(clicked.length, 1);
});

test("Graft's own closed-shadow overlay is never a target", async () => {
  const { runtime, clicked } = rootRuntime(overlayPort({}));
  const result = await clickExtensionOverlayWith(
    runtime,
    ROOT,
    { text: "Work account" },
    new Set([4]),
  );
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "NO_OVERLAY_PRESENT");
  assert.equal(clicked.length, 0);
});

test("no overlay present fails precisely and never clicks the page", async () => {
  const port = fakePort((session, method) =>
    method === "DOM.getDocument"
      ? { root: doc([el(2, "body", {}, [el(3, "input", {})])]) }
      : undefined,
  );
  const { runtime, clicked } = rootRuntime(port);
  const result = await clickExtensionOverlayWith(runtime, ROOT, { text: "Work" });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "NO_OVERLAY_PRESENT");
  assert.equal(clicked.length, 0);
});

test("a point that hits the page underneath is refused, not clicked", async () => {
  const port = overlayPort({ hit: 3 });
  const { runtime, clicked } = rootRuntime(port);
  const result = await clickExtensionOverlayWith(runtime, ROOT, { text: "Work account" });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "PAGE_UNDERNEATH");
  assert.equal(clicked.length, 0);
});

test("Escape alone evicts when the browser closes the menu", async () => {
  const state = {};
  const port = overlayPort(state);
  const { runtime } = rootRuntime(port);
  runtime.escape = async () => {
    state.escaped = true;
  };
  const result = await evictAutofillOverlayWith(runtime, ROOT);
  assert.equal(result.detected.present, true);
  assert.equal(result.evicted, true);
  assert.deepEqual(
    result.steps.map((step) => [step.step, step.overlayStillPresent]),
    [["escape", false]],
  );
});

test("eviction keeps a fixed order and removes the overlay as the last resort", async () => {
  const state = {};
  const port = overlayPort(state);
  const { runtime } = rootRuntime(port);
  const result = await evictAutofillOverlayWith(runtime, ROOT);
  assert.equal(result.evicted, true);
  assert.deepEqual(
    result.steps.map((step) => [step.step, step.overlayStillPresent]),
    [
      ["escape", true],
      ["blur", true],
      ["remove", false],
    ],
  );
  assert.ok(port.calls.some((call) => call.method === "DOM.removeNode"));
});

const MANAGER_URL = "chrome-extension://abc123/bitwarden/menu.html";
const MANAGER_FRAMES = [
  ...ROOT,
  {
    sessionId: "session-ext",
    targetId: "ext-target",
    frameId: "ext-frame",
    url: MANAGER_URL,
    extension: true,
    parentFrameId: "root",
  },
];
const MANAGER_MENU = doc(
  [
    el(1, "html", {}, [
      el(2, "body", {}, [
        el(20, "div", { role: "listbox" }, [
          el(21, "div", { role: "option", "aria-label": "ada@example.com" }, []),
          el(22, "div", { role: "option", "aria-label": "work@example.com" }, []),
        ]),
      ]),
    ]),
  ],
  "ext-frame",
  MANAGER_URL,
);

function managerPort(state = {}) {
  return fakePort((session, method, params) => {
    if (method === "DOM.getDocument")
      return {
        root:
          session === "session-ext"
            ? MANAGER_MENU
            : doc([el(2, "body", {}, [el(3, "input", { id: "password", type: "password" })])]),
      };
    if (method === "DOM.getOuterHTML")
      return {
        outerHTML:
          params?.backendNodeId === 21
            ? '<div role="option">ada@example.com</div>'
            : '<div role="option">work@example.com</div>',
      };
    if (method === "DOM.getBoxModel")
      return { model: { border: [100, 200, 300, 200, 300, 232, 100, 232] } };
    if (method === "DOM.getNodeForLocation")
      return { backendNodeId: state.hit ?? 21, frameId: "ext-frame" };
    if (method === "DOM.getFrameOwner") return { backendNodeId: undefined };
    return undefined;
  });
}

test("a manager menu inside its own extension frame is detected and its first suggestion clicked", async () => {
  // The sequence the opted-in pick relies on: detection names the same manager the page scan
  // anchored, then the first suggestion node is clicked at its hit-tested root point. This
  // needs an attached session (the port exists only over one); when attach itself is blocked
  // by this frame, autofillPickPlan takes the blocked fallback instead (autofill-sweeper.test).
  const port = managerPort();
  const { runtime, clicked } = rootRuntime(port);
  const { detectAutofillOverlayWith } = await import("../dist/native-browser-extension-overlay.js");
  const detected = await detectAutofillOverlayWith(runtime, MANAGER_FRAMES);
  assert.equal(detected.detection.present, true);
  assert.equal(detected.detection.provider, "bitwarden");
  assert.equal(detected.detection.type, "extension-frame");

  const result = await clickExtensionOverlayWith(runtime, MANAGER_FRAMES, { index: 0 });
  assert.equal(result.clicked, true);
  assert.equal(result.overlay.provider, "bitwarden");
  assert.equal(result.overlay.type, "extension-frame");
  assert.equal(result.frame.url, MANAGER_URL);
  assert.equal(result.target.text, "ada@example.com");
  assert.deepEqual(clicked, [{ x: 200, y: 220 }]);
  // The mocked CDP boundary saw the scan on the extension session, the geometry read, and
  // the hit test, in that order, before any click went out.
  const sequence = port.calls.map((call) => `${call.session ?? "root"}:${call.method}`);
  const scanAt = sequence.indexOf("session-ext:DOM.getDocument");
  const boxAt = sequence.indexOf("session-ext:DOM.getBoxModel");
  const hitAt = sequence.indexOf("root:DOM.getNodeForLocation");
  assert.ok(scanAt >= 0 && boxAt > scanAt && hitAt > boxAt, sequence.join(" | "));
});

test("scan counts closed shadow roots and extension frames", async () => {
  const scan = await scanOverlay(rootRuntime(overlayPort({})).runtime, ROOT);
  assert.equal(scan.closedShadowRoots, 1);
  assert.equal(scan.extensionFrames, 0);
});

test("the autofill menu lists every suggestion and clicks the named one, not the first", async () => {
  const port = managerPort({ hit: 22 });
  const { runtime, clicked } = rootRuntime(port);
  const listed = await listAutofillOverlayChoicesWith(runtime, MANAGER_FRAMES);
  assert.equal(listed.detection.present, true);
  assert.equal(listed.detection.provider, "bitwarden");
  assert.deepEqual(listed.choices, ["ada@example.com", "work@example.com"]);
  const clickedWork = await clickAutofillOverlayChoiceWith(
    runtime,
    MANAGER_FRAMES,
    "work@example.com",
  );
  assert.equal(clickedWork.clicked, true);
  assert.equal(clickedWork.target.text, "work@example.com");
  assert.equal(clicked.length, 1);
  const missing = await clickAutofillOverlayChoiceWith(
    runtime,
    MANAGER_FRAMES,
    "nobody@example.com",
  );
  assert.equal(missing.clicked, false);
  assert.equal(missing.reason, "TARGET_NOT_FOUND");
  assert.equal(clicked.length, 1, "a missing suggestion never clicks anything");
});
