// Engine honesty wave: monotonic per-tab refs (never recycled onto a new element), restricted
// page refusals, typed-input read-back verification, explicit checkbox helpers, and 1200 px
// vision screenshots with a fullSize opt-out.
import assert from "node:assert/strict";
import test from "node:test";
import { describeError, errorNextCall, ERROR_CODES } from "@browserkit/protocol";

globalThis.chrome = {
  runtime: { id: "own-extension-id", onInstalled: { addListener() {} } },
  tabs: { get: async () => ({}), onRemoved: { addListener() {} } },
  debugger: {
    sendCommand: async () => ({}),
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
  },
};

const { allocateTabRef, nextTabRefNumber, resetTabRefs, tabRefCount } =
  await import("../dist/observe/ref-counter.js");
const { createSemanticNodes } = await import("../dist/observe/semantic-nodes.js");
const { resolveElement } = await import("../dist/native-browser-debugger.js");
const { targetIdentity } = await import("../dist/native-browser-common.js");
const { restrictedPageOf, restrictedPageError, assertActionablePage, frameUrlOf } =
  await import("../dist/observe/restricted-page.js");
const {
  decodeTypeEscapes,
  typedText,
  readbackMatches,
  readbackMismatchError,
  checkboxStep,
  notCheckboxError,
  checkboxUnchangedError,
} = await import("../dist/input-honesty.js");
const { expectedValue } = await import("../dist/native-browser-effect.js");
const { fitScreenshot, screenshotClip, SCREENSHOT_MAX_DIMENSION } =
  await import("../dist/screenshot-size.js");
const { browserObservationRefs } = await import("../dist/native-browser-observation.js");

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

test("ref ids come from monotonic per-tab counters and a remount never recycles an old id", () => {
  resetTabRefs();
  assert.equal(allocateTabRef("tab-a"), "e0");
  assert.equal(allocateTabRef("tab-a"), "e1");
  // Each frame prefix has its own counter, so f1's first id is f1:e0, not shifted by the root.
  assert.equal(allocateTabRef("tab-a", "f1:"), "f1:e0");
  assert.equal(allocateTabRef("tab-a", "f2:"), "f2:e0");
  assert.equal(allocateTabRef("tab-b"), "e0");
  assert.equal(tabRefCount("tab-a"), 4);
  assert.equal(nextTabRefNumber("tab-a"), 2);
  assert.equal(nextTabRefNumber("tab-a", "f1:"), 1);

  const tab = "target-tab";
  const allocate = () => allocateTabRef(tab);
  const first = createSemanticNodes(
    [axNode(1, "button", "Save changes"), axNode(2, "button", "Cancel")],
    {},
    { allocateRef: allocate },
  );
  assert.deepEqual(
    first.nodes.map((node) => node.ref),
    ["e0", "e1"],
  );
  // A remount replaces Save's DOM node: it takes the next fresh id, while unchanged Cancel keeps e1.
  const second = createSemanticNodes(
    [axNode(21, "button", "Save changes"), axNode(2, "button", "Cancel")],
    {},
    { refs: first.refs, allocateRef: allocate },
  );
  assert.deepEqual(
    second.nodes.map((node) => node.ref),
    ["e2", "e1"],
  );
  assert.equal(second.refs.has("e0"), false);
  assert.equal(second.refs.get("e2").backendNodeId, 21);
});

test("acting on a stale ref fails with STALE_REF naming the ref, never another node", async () => {
  const target = {
    clientInstanceId: "00000000-0000-4000-8000-000000000001",
    browserRunId: "00000000-0000-4000-8000-000000000002",
    tabId: 5,
    tabIncarnation: "inc-1",
  };
  const key = targetIdentity(target);
  const snapshotId = "11111111-1111-4111-8111-111111111111";
  const refs = new Map([
    [
      snapshotId,
      new Map([["e7", { backendNodeId: 70, role: "button", name: "Save", documentEpoch: 2 }]]),
    ],
  ]);
  const latestSnapshots = new Map([[key, snapshotId]]);
  // The node behind e7 is gone from the page; no other node may be recovered for it.
  globalThis.chrome.debugger.sendCommand = async () => ({});
  const error = await resolveElement(
    { tabId: 5 },
    { kind: "ref", snapshotId, ref: "e7" },
    target,
    refs,
    latestSnapshots,
    2,
  ).then(
    () => undefined,
    (caught) => caught,
  );
  assert.equal(error?.message, "STALE_REF");
  assert.match(error.detail, /e7/);
  // A ref absent from the snapshot names itself too.
  const missing = await resolveElement(
    { tabId: 5 },
    { kind: "ref", snapshotId, ref: "e8" },
    target,
    refs,
    latestSnapshots,
    2,
  ).then(
    () => undefined,
    (caught) => caught,
  );
  assert.equal(missing?.message, "STALE_REF");
  assert.match(missing.detail, /e8/);
  void browserObservationRefs;
});

test("restricted pages and frames are classified and refused with RESTRICTED_PAGE", () => {
  assert.equal(restrictedPageOf("chrome://settings")?.kind, "chrome");
  assert.equal(restrictedPageOf("chrome-error://chromewebdata/")?.kind, "error");
  assert.equal(
    restrictedPageOf("chrome-extension://foreign-extension/blocked.html", "mine")?.kind,
    "extension",
  );
  assert.equal(restrictedPageOf("chrome-extension://mine/home.html", "mine"), undefined);
  assert.equal(restrictedPageOf("https://example.test/"), undefined);

  const chrome = restrictedPageError(restrictedPageOf("chrome://settings"));
  assert.equal(chrome.message, "RESTRICTED_PAGE");
  assert.match(chrome.detail, /chrome:\/\/settings/);
  assert.match(chrome.detail, /ask the user/i);

  const frame = restrictedPageError(
    restrictedPageOf("chrome-extension://foreign-extension/menu.html", "mine"),
  );
  assert.match(frame.detail, /another extension|extension's/i);
  assert.match(frame.detail, /close/i);

  assert.throws(() => assertActionablePage("chrome://extensions", "mine"), /RESTRICTED_PAGE/);
  assert.doesNotThrow(() => assertActionablePage("https://example.test/"));
  assert.doesNotThrow(() => assertActionablePage("chrome-extension://mine/home.html", "mine"));

  const tree = {
    frame: { id: "root", url: "https://example.test/" },
    childFrames: [
      { frame: { id: "child", url: "chrome-extension://foreign-extension/menu.html" } },
    ],
  };
  assert.equal(frameUrlOf(tree, "child"), "chrome-extension://foreign-extension/menu.html");
});

test("RESTRICTED_PAGE is in the shared error catalog with a safe next call and hint", () => {
  assert.ok(ERROR_CODES.includes("RESTRICTED_PAGE"));
  const text = describeError("RESTRICTED_PAGE", "chrome://settings");
  assert.match(text, /restricted page|chrome:\/\//i);
  assert.equal(errorNextCall("RESTRICTED_PAGE"), "browser.tabs()");
});

test("type escapes decode newline, tab, carriage return and doubled backslashes", () => {
  assert.equal(decodeTypeEscapes("one\\ntwo\\tthree"), "one\ntwo\tthree");
  assert.equal(decodeTypeEscapes("a\\r\\nb"), "a\r\nb");
  assert.equal(decodeTypeEscapes("literal\\\\n and \\\\t"), "literal\\n and \\t");
  assert.equal(decodeTypeEscapes("keep \\q intact"), "keep \\q intact");
  assert.equal(typedText("a\\nb", true), "a\nb");
  assert.equal(typedText("a\\nb", false), "a\\nb");
  assert.equal(expectedValue({ op: "fill", value: "row1\\nrow2", escapes: true }), "row1\nrow2");
});

test("read-back check accepts line-ending differences and fails loudly on a mismatch", () => {
  assert.equal(readbackMatches("a\nb", "a\r\nb"), true);
  assert.equal(readbackMatches("hello", "hello"), true);
  assert.equal(readbackMatches("hello", "helo"), false);
  assert.equal(readbackMatches("hello", undefined), false);
  const error = readbackMismatchError("hello", "hel");
  assert.equal(error.message, "INPUT_NOT_APPLIED");
  assert.match(error.detail, /read back "hel" instead of "hello"/);
  assert.match(error.detail, /\{verify: false\}/);
});

test("checkbox helpers never blind-toggle: known state decides, unknown state refuses", () => {
  assert.equal(checkboxStep(true, true), "already");
  assert.equal(checkboxStep(false, true), "click");
  assert.equal(checkboxStep(true, false), "click");
  assert.equal(checkboxStep(undefined, true), "unknown");
  assert.equal(notCheckboxError('button "Submit"').message, "INVALID_TARGET");
  assert.match(notCheckboxError("button").detail, /boolean checked state/);
  const unchanged = checkboxUnchangedError('checkbox "Terms"', true, false);
  assert.equal(unchanged.message, "INPUT_NOT_APPLIED");
  assert.match(unchanged.detail, /still unchecked/);
});

test("the code API exposes verified type/escapes and explicit idempotent check helpers", async () => {
  const { browserPlaywrightApi } = await import("../dist/code-api-playwright.js");
  const { browserTargetApi } = await import("../dist/code-api-target.js");
  assert.match(browserPlaywrightApi, /__decodeTypeEscapes/);
  assert.match(
    browserPlaywrightApi,
    /type: \(value, options\) => self\(\)\.fill\(value, options\)/,
  );
  assert.match(browserPlaywrightApi, /pressSequentially: async \(value, options = \{\}\)/);
  assert.match(browserPlaywrightApi, /pass \{verify: false\}/);
  assert.match(
    browserPlaywrightApi,
    /if \(state === true\) return \{checked: true, unchanged: true\}/,
  );
  assert.match(browserTargetApi, /async function __targetCheck/);
  assert.match(
    browserTargetApi,
    /if \(node\.checked === want\) return \{checked: want, unchanged: true\}/,
  );
  assert.match(browserTargetApi, /escapes:true/);
  assert.match(browserTargetApi, /verify:false/);
});

test("screenshots scale to a 1200 px longest side by default and keep full size on opt-out", () => {
  assert.equal(SCREENSHOT_MAX_DIMENSION, 1200);
  const big = fitScreenshot(2400, 1600);
  assert.equal(big.resized, true);
  assert.equal(big.scale, 0.5);
  assert.equal(big.width, 1200);
  assert.equal(big.height, 800);
  const tall = fitScreenshot(1000, 3000);
  assert.equal(tall.width, 400);
  assert.equal(tall.height, 1200);
  const native = fitScreenshot(2400, 1600, { fullSize: true });
  assert.deepEqual(native, { scale: 1, width: 2400, height: 1600, resized: false });
  const small = fitScreenshot(800, 600);
  assert.equal(small.scale, 1);
  assert.equal(screenshotClip(800, 600), undefined);
  assert.deepEqual(screenshotClip(2400, 1600), {
    x: 0,
    y: 0,
    width: 2400,
    height: 1600,
    scale: 0.5,
  });
  assert.equal(screenshotClip(2400, 1600, { fullSize: true }), undefined);
});
