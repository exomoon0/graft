// A dialog opening or an inert transition mid-click is retried once against a fresh state read,
// so text/ref targets re-resolve against the active document/dialog instead of failing with a
// false TARGET_LOST. Runs the real sandbox fragments in a vm with fake host calls.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { BrowserStepSchema } from "@browserkit/protocol";
import { browserTargetApi } from "../dist/code-api-target.js";

const TRANSITION =
  "TARGET_BLOCKED: A dialog opened while the press was going out; the tab is still open. Re-read the active dialog with bu.state() and act inside it. tab 1 (https://x.test/) while the agent tried click";

test("a target action retries once against a fresh snapshot after an inert/dialog transition", async () => {
  const states = new Map();
  const calls = [];
  let snapshots = 0;
  const target = { tabId: 1 };
  const key = (value) => JSON.stringify(value);
  states.set(key(target), {
    nodes: [{ backendNodeId: 101, ref: "e5", role: "button", name: "Save" }],
    documentEpoch: 1,
    snapshotId: "s1",
  });
  const ctx = {
    __states: states,
    __key: key,
    __sleep: async () => {},
    __wire: (element) => element,
    __pointerFields: () => ({}),
    __stepTimeout: () => undefined,
    __locatorFor: () => null,
    __locator: () => ({ click: async () => ({ kind: "locator" }) }),
    __element: (tab, ref) => {
      const state = states.get(key(tab));
      const node = state?.nodes.find(
        (item) => String(item.ref) === String(ref) || String(item.backendNodeId) === String(ref),
      );
      if (!node) throw new Error("STALE_REF: id absent from the latest state");
      return { kind: "backend", backendNodeId: node.backendNodeId };
    },
    __step: async (step) => {
      calls.push(step);
      if (calls.length === 1) throw new Error(TRANSITION);
      return { kind: "action", effect: "confirmed" };
    },
    browser: {
      page: () => ({
        snapshot: async (options = {}) => {
          const current = states.get(key(target));
          if (options.lookup) return current;
          snapshots += 1;
          const next = {
            nodes: [{ backendNodeId: 202, ref: "e5", role: "button", name: "Save" }],
            documentEpoch: 2,
            snapshotId: "s2",
          };
          states.set(key(target), next);
          return next;
        },
      }),
    },
    bu: { state: async () => "" },
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(browserTargetApi, ctx);
  const actions = vm.runInContext("__targetActions({tabId: 1}, {})", ctx);
  const result = await actions.click("e5");
  assert.equal(result.kind, "action");
  assert.equal(snapshots, 1, "the transition refreshed the state once");
  assert.equal(calls.length, 2, "the click ran twice: once before, once after the refresh");
  assert.equal(calls[0].element.backendNodeId, 101);
  assert.equal(calls[1].element.backendNodeId, 202);
});

const KEY = {
  clientInstanceId: "11111111-1111-4111-8111-111111111111",
  browserRunId: "22222222-2222-4222-8222-222222222222",
  tabId: 562429985,
  tabIncarnation: "33333333-3333-4333-8333-333333333333",
};
const TAB = {
  target: KEY,
  windowId: 1,
  index: 0,
  url: "https://x.test/",
  title: "X",
  status: "complete",
  active: true,
  pinned: false,
  groupId: -1,
  documentEpoch: 1,
  mine: true,
  label: "p1",
};

const sandbox = readFileSync(new URL("../src/code-realm-source.ts", import.meta.url), "utf8");

async function sandboxSource() {
  const from = new Map();
  for (const match of sandbox.matchAll(/import \{([^}]+)\} from "\.\/([\w-]+)\.js";/g))
    for (const name of match[1].split(",").map((part) => part.trim()))
      if (name) from.set(name, match[2]);
  const list = /evaluate\(\s*\[([\s\S]*?)\]\.join/.exec(sandbox);
  assert.ok(list, "code-realm-source.ts evaluates a joined list of runtime parts");
  const parts = [];
  for (const name of list[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const file = from.get(name);
    const module = await import(new URL(`../dist/${file}.js`, import.meta.url));
    parts.push(module[name]);
  }
  return parts.join("\n");
}

test("page.press retries once against the refreshed state after a dialog/inert transition", async () => {
  const steps = [];
  let observes = 0;
  let presses = 0;
  const context = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    performance,
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
  };
  vm.createContext(context);
  context.globalThis = context;
  context.window = context;
  context.__call = async (request) => {
    if (request && typeof request.op === "string") {
      if (request.internal === true) delete request.internal;
      const parsed = BrowserStepSchema.safeParse(request);
      if (!parsed.success) throw new Error(`INVALID_INPUT: ${request.op}`);
      steps.push(parsed.data);
    }
    if (request?.browserInfo) return { clientInstanceIds: [KEY.clientInstanceId] };
    if (request?.op === "listTabs") return { kind: "tabs", focusedWindowId: 1, tabs: [TAB] };
    if (request?.op === "observe") {
      observes += 1;
      const node = observes === 1 ? 101 : 202;
      return {
        kind: "semantic",
        target: request.target,
        url: TAB.url,
        title: TAB.title,
        nodes: [{ backendNodeId: node, ref: "e5", role: "button", name: "Save" }],
        documentEpoch: observes === 1 ? 1 : 2,
        snapshotId: observes === 1 ? "s1" : "s2",
      };
    }
    if (request?.op === "press") {
      presses += 1;
      if (presses === 1) throw new Error(TRANSITION);
      return { kind: "action", outcome: "pressed", url: TAB.url };
    }
    return {};
  };
  vm.runInContext(await sandboxSource(), context, { filename: "sandbox.js" });
  vm.runInContext("__beginCell()", context);
  const value = await vm.runInContext(
    `(async () => {
      const p = await browser.page(${JSON.stringify(KEY)});
      await p.snapshot();
      return await p.press("e5", "Enter");
    })()`,
    context,
  );
  const observedBeforeFinish = observes;
  await vm.runInContext("__finishCell()", context).catch(() => undefined);
  assert.equal(value?.outcome, "pressed");
  assert.equal(observedBeforeFinish, 2, "the transition refreshed the observation once");
  const pressSteps = steps.filter((step) => step.op === "press");
  assert.equal(pressSteps.length, 2);
  assert.equal(pressSteps[0].element.backendNodeId, 101);
  assert.equal(pressSteps[1].element.backendNodeId, 202);
});
