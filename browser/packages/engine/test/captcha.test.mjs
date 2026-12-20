// captcha.inspect / captcha.solve: detection against linkedom fixtures, tight cropped capture
// and bounded local solving (stage clamp, rejected-repeat handoff, human-shaped pointer input).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { browserCaptchaApi } from "../dist/code-api-captcha.js";
import { HELP_TOPICS } from "../dist/code-api-help.js";
import { preludeFunction } from "../dist/trusted-locator-reads.js";

const FIXTURE = readFileSync(new URL("./fixtures/captcha-widgets.html", import.meta.url), "utf8");
const MANAGED = readFileSync(new URL("./fixtures/captcha-managed.html", import.meta.url), "utf8");
const DETECT_SOURCE = preludeFunction(browserCaptchaApi, "__captchaDetectPage");

function box(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function detectionOn(html, boxes, { hash = "#", width = 1024, height = 768 } = {}) {
  const { document, window } = parseHTML(html);
  window.innerWidth = width;
  window.innerHeight = height;
  for (const el of document.querySelectorAll("*")) {
    const selector = el.id
      ? `#${el.id}`
      : `.${String(el.className || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .join(".")}`;
    const found = boxes[selector] || boxes[el.tagName.toLowerCase()] || {};
    el.getBoundingClientRect = () => found;
    if (typeof el.matches !== "function") el.matches = () => false;
  }
  const fn = new Function(
    "document",
    "window",
    "location",
    "performance",
    "getComputedStyle",
    `${DETECT_SOURCE}\nreturn __captchaDetectPage;`,
  )(document, window, { href: `https://verify.test/check${hash}` }, { timeOrigin: 123456 }, () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  }));
  return fn({});
}

const WIDGET_BOXES = {
  ".g-recaptcha": box(20, 20, 300, 70),
  "#remember": box(290, 20, 20, 20),
  ".cf-turnstile": box(20, 130, 300, 65),
  ".captcha-slider": box(20, 240, 300, 44),
  ".slider-track": box(20, 258, 300, 8),
  ".slider-handle": box(20, 240, 40, 44),
  "#challenge-grid": box(20, 352, 180, 180),
};

test("fixture detection covers checkbox, Turnstile, slider and image-grid stages", () => {
  const detected = detectionOn(FIXTURE, WIDGET_BOXES);
  const stages = detected.challenges.map((challenge) => challenge.stage);
  assert.deepEqual(stages, ["checkbox", "turnstile", "slider", "image-grid"]);
  const byStage = Object.fromEntries(detected.challenges.map((item) => [item.stage, item]));
  assert.deepEqual(
    [byStage.checkbox.autoSolvable, byStage.checkbox.needsVision, byStage.checkbox.bounds],
    [true, false, { x: 20, y: 20, width: 300, height: 70 }],
  );
  assert.deepEqual(
    [byStage.turnstile.autoSolvable, byStage.turnstile.needsVision, byStage.turnstile.bounds],
    [true, false, { x: 20, y: 130, width: 300, height: 65 }],
  );
  assert.deepEqual(
    [byStage.slider.autoSolvable, byStage.slider.needsVision, byStage.slider.bounds],
    [true, false, { x: 20, y: 240, width: 300, height: 44 }],
  );
  assert.deepEqual(byStage.slider.action, {
    kind: "drag",
    from: { x: 40, y: 262 },
    to: { x: 308, y: 262 },
  });
  assert.deepEqual(
    [byStage["image-grid"].autoSolvable, byStage["image-grid"].needsVision],
    [false, true],
  );
  // The Remember me checkbox is a decoy, not a challenge.
  assert.equal(detected.challenges.filter((item) => item.stage === "checkbox").length, 1);
  assert.equal(byStage.checkbox.action.kind, "click");
  assert.ok(byStage.checkbox.action.x < 60 && byStage.checkbox.action.y === 55);
});

test("managed-challenge fixture is detected as a non-auto stage", () => {
  const detected = detectionOn(MANAGED, { "#challenge-stage": box(40, 40, 420, 180) });
  assert.deepEqual(detected.challenges, [
    {
      stage: "managed-challenge",
      autoSolvable: false,
      needsVision: false,
      bounds: { x: 40, y: 40, width: 420, height: 180 },
      action: null,
    },
  ]);
});

test("widget iframes are classified by provider URL, including a puzzle bframe", () => {
  const html = `<!doctype html><title>Check</title><body>
    <iframe id="turnstile" src="https://challenges.cloudflare.com/turnstile/v0/widget"></iframe>
    <iframe id="recaptcha" src="https://www.google.com/recaptcha/api2/anchor?k=x"></iframe>
    <iframe id="puzzle" src="https://www.google.com/recaptcha/api2/bframe?k=x"></iframe>
    <iframe id="hcaptcha" src="https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=checkbox"></iframe>
  </body>`;
  const detected = detectionOn(html, {
    "#turnstile": box(10, 10, 300, 65),
    "#recaptcha": box(10, 90, 300, 70),
    "#puzzle": box(10, 180, 400, 400),
    "#hcaptcha": box(10, 600, 300, 78),
  });
  assert.deepEqual(
    detected.challenges.map((item) => [item.stage, item.needsVision]),
    [
      ["checkbox", false],
      ["checkbox", false],
      ["turnstile", false],
      ["image-grid", true],
    ].sort((a, b) => {
      const order = ["checkbox", "turnstile", "slider", "image-grid", "managed-challenge"];
      return order.indexOf(a[0]) - order.indexOf(b[0]);
    }),
  );
});

test("bounds limit detection to intersecting challenge widgets", () => {
  const onlyCheckbox = detectionOn(FIXTURE, WIDGET_BOXES);
  const filtered = detectionOn(FIXTURE, WIDGET_BOXES);
  assert.equal(filtered.challenges.length, 4);
  const range = box(0, 0, 340, 115);
  const { document, window } = parseHTML(FIXTURE);
  window.innerWidth = 1024;
  window.innerHeight = 768;
  for (const el of document.querySelectorAll("*")) {
    const selector = el.id
      ? `#${el.id}`
      : `.${String(el.className || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .join(".")}`;
    const found = WIDGET_BOXES[selector] || {};
    el.getBoundingClientRect = () => found;
    if (typeof el.matches !== "function") el.matches = () => false;
  }
  const fn = new Function(
    "document",
    "window",
    "location",
    "performance",
    "getComputedStyle",
    `${DETECT_SOURCE}\nreturn __captchaDetectPage;`,
  )(document, window, { href: "https://verify.test/check" }, { timeOrigin: 1 }, () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  }));
  const bounded = fn({
    bounds: { x: range.left, y: range.top, width: range.width, height: range.height },
  });
  assert.deepEqual(
    bounded.challenges.map((item) => item.stage),
    ["checkbox"],
  );
  assert.equal(onlyCheckbox.challenges.length, 4);
  // A slice of the challenge box reports the intersection, never outside the filter.
  const partial = fn({ bounds: { x: 100, y: 30, width: 1000, height: 30 } });
  assert.deepEqual(partial.challenges[0].bounds, { x: 100, y: 30, width: 220, height: 30 });
});

function realm(rawOrFactory, handlers = {}) {
  const calls = { clicks: [], drags: [], artifacts: [], screenshots: [], human: 0 };
  const page = {
    peek: async (_fn, arg) => {
      const value = typeof rawOrFactory === "function" ? rawOrFactory(arg) : rawOrFactory;
      return typeof value === "function" ? value(arg) : value;
    },
    clickAt: async (x, y, options) => {
      calls.clicks.push({ x, y, options });
      if (handlers.click) await handlers.click(x, y, options);
    },
    drag: async (options) => {
      calls.drags.push(options);
      if (handlers.drag) await handlers.drag(options);
    },
    cdp: async (method, params) => {
      calls.screenshots.push({ method, params });
      return { data: "iVBORw0KGgo=" };
    },
  };
  const __call = async (request) => {
    if (request.humanInput) calls.human += 1;
    if (request.workspace === "artifact") {
      calls.artifacts.push(request);
      return { path: `/ws/${request.name}` };
    }
    return {};
  };
  const __sleep = (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 2)));
  const realmCaptcha = new Function(
    "browser",
    "__call",
    "__key",
    "__lastTarget",
    "__sleep",
    `${browserCaptchaApi}\nreturn captcha;`,
  )(
    { page: () => page },
    __call,
    (target) => String(target?.tabId ?? "tab"),
    { tabId: 7 },
    __sleep,
  );
  return { captcha: realmCaptcha, calls };
}

test("inspect returns the public shape and saves a tight cropped capture", async () => {
  const raw = {
    docId: "doc-1",
    width: 1024,
    height: 768,
    scrollX: 10,
    scrollY: 20,
    challenges: [
      {
        stage: "checkbox",
        autoSolvable: true,
        needsVision: false,
        bounds: { x: 20, y: 20, width: 100, height: 40 },
        action: { kind: "click", x: 40, y: 40 },
      },
      {
        stage: "image-grid",
        autoSolvable: false,
        needsVision: true,
        bounds: { x: 200, y: 100, width: 180, height: 180 },
        action: null,
      },
    ],
  };
  const { captcha, calls } = realm(raw);
  const result = await captcha.inspect();
  assert.deepEqual(result.challenges, [
    {
      stage: "checkbox",
      autoSolvable: true,
      needsVision: false,
      bounds: { x: 20, y: 20, width: 100, height: 40 },
    },
    {
      stage: "image-grid",
      autoSolvable: false,
      needsVision: true,
      bounds: { x: 200, y: 100, width: 180, height: 180 },
    },
  ]);
  assert.equal(result.detected, true);
  assert.equal(Object.hasOwn(result.challenges[0], "action"), false);
  assert.equal(calls.screenshots.length, 1);
  assert.deepEqual(calls.screenshots[0], {
    method: "Page.captureScreenshot",
    params: {
      format: "png",
      clip: { x: 24, y: 34, width: 372, height: 272, scale: 1 },
    },
  });
  assert.equal(calls.artifacts.length, 1);
  assert.match(calls.artifacts[0].name, /^captcha\/captcha-\d+\.png$/);
  assert.equal(calls.artifacts[0].base64, true);
  assert.equal(result.imagePath, `/ws/${calls.artifacts[0].name}`);
});

test("inspect without challenges saves no image; invalid bounds are refused", async () => {
  const raw = { docId: "doc", width: 800, height: 600, scrollX: 0, scrollY: 0, challenges: [] };
  const { captcha, calls } = realm(raw);
  assert.deepEqual(await captcha.inspect(), { detected: false, challenges: [] });
  assert.equal(calls.artifacts.length, 0);
  assert.equal(calls.screenshots.length, 0);
  await assert.rejects(
    () => captcha.inspect({ x: 0, y: 0, width: 0, height: 20 }),
    /INVALID_INPUT/,
  );
  await assert.rejects(() => captcha.inspect("nope"), /INVALID_INPUT/);
});

test("inspect passes normalized bounds to the page detector", async () => {
  let seen;
  const raw = { docId: "doc", width: 800, height: 600, scrollX: 0, scrollY: 0, challenges: [] };
  const { captcha } = realm((arg) => {
    seen = arg;
    return raw;
  });
  await captcha.inspect({ x: 10.4, y: 20.6, width: 100.2, height: 50.8 });
  assert.deepEqual(seen, { bounds: { x: 10, y: 21, width: 100, height: 51 } });
  await captcha.inspect([5, 6, 70, 80]);
  assert.deepEqual(seen, { bounds: { x: 5, y: 6, width: 70, height: 80 } });
});

test("solve strictly clamps maxStages to 1..3 and uses the 45000 ms timeout default", async () => {
  const raw = { docId: "doc", width: 800, height: 600, scrollX: 0, scrollY: 0, challenges: [] };
  const cases = [
    [undefined, 3, 45000],
    [0, 1, 45000],
    [-9, 1, 45000],
    [2.9, 2, 45000],
    [99, 3, 45000],
    ["2", 2, 45000],
    [Number.NaN, 3, 45000],
  ];
  for (const [given, expected, timeout] of cases) {
    const { captcha } = realm(raw);
    const outcome = await captcha.solve(given === undefined ? {} : { maxStages: given });
    assert.equal(outcome.maxStages, expected, `maxStages ${given}`);
    assert.equal(outcome.timeoutMs, timeout, `timeoutMs ${given}`);
    assert.equal(outcome.reason, "no-challenge");
    assert.equal(outcome.solved, true);
    assert.equal(outcome.handoffRequired, false);
  }
});

function challenge(stage, bounds, action, flags = {}) {
  return {
    stage,
    autoSolvable: flags.autoSolvable ?? true,
    needsVision: flags.needsVision ?? false,
    bounds,
    action,
  };
}

test("a click that opens a new stage stops at maxStages=1 with handoffRequired", async () => {
  const checkbox = challenge(
    "checkbox",
    { x: 20, y: 20, width: 300, height: 70 },
    { kind: "click", x: 50, y: 55 },
  );
  const slider = challenge(
    "slider",
    { x: 20, y: 140, width: 300, height: 44 },
    {
      kind: "drag",
      from: { x: 40, y: 162 },
      to: { x: 308, y: 162 },
    },
  );
  let state = {
    docId: "doc-1",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [checkbox],
  };
  const { captcha, calls } = realm(() => structuredClone(state), {
    click: () => {
      state = { ...state, challenges: [slider] };
    },
  });
  const outcome = await captcha.solve({ maxStages: 1 });
  assert.equal(outcome.maxStages, 1);
  assert.equal(outcome.solved, false);
  assert.equal(outcome.handoffRequired, true);
  assert.equal(outcome.reason, "max-stages");
  assert.equal(outcome.stagesAttempted, 1);
  assert.deepEqual(outcome.attempts, [
    { stage: "checkbox", outcome: "progressed", ms: outcome.attempts[0].ms },
  ]);
  assert.deepEqual(
    outcome.remaining.map((item) => item.stage),
    ["slider"],
  );
  assert.equal(calls.clicks.length, 1);
  assert.equal(calls.clicks[0].options.human, true);
  assert.equal(calls.drags.length, 0);
  assert.ok(calls.human >= 1);
});

test("solve clears after a real click and reports the cleared outcome", async () => {
  const checkbox = challenge(
    "checkbox",
    { x: 20, y: 20, width: 300, height: 70 },
    { kind: "click", x: 50, y: 55 },
  );
  let state = {
    docId: "doc-1",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [checkbox],
  };
  const { captcha, calls } = realm(() => structuredClone(state), {
    click: () => {
      state = { ...state, challenges: [] };
    },
  });
  const outcome = await captcha.solve({ timeoutMs: 2000 });
  assert.equal(outcome.solved, true);
  assert.equal(outcome.handoffRequired, false);
  assert.equal(outcome.reason, "cleared");
  assert.equal(outcome.stagesAttempted, 1);
  assert.equal(outcome.attempts[0].outcome, "cleared");
  assert.equal(calls.clicks.length, 1);
});

test("slider stage drags along a human-shaped path and clears", async () => {
  const slider = challenge(
    "slider",
    { x: 20, y: 140, width: 300, height: 44 },
    {
      kind: "drag",
      from: { x: 40, y: 162 },
      to: { x: 308, y: 162 },
    },
  );
  let state = {
    docId: "doc-1",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [slider],
  };
  const { captcha, calls } = realm(() => structuredClone(state), {
    drag: () => {
      state = { ...state, challenges: [] };
    },
  });
  const outcome = await captcha.solve({ timeoutMs: 2000 });
  assert.equal(outcome.solved, true);
  assert.equal(outcome.reason, "cleared");
  assert.equal(calls.drags.length, 1);
  const path = calls.drags[0].path;
  assert.ok(path.length >= 4);
  assert.deepEqual(path[0], { x: 40, y: 162 });
  assert.deepEqual(path.at(-1), { x: 308, y: 162 });
  assert.equal(calls.drags[0].steps, 24);
  assert.ok(calls.human >= 1);
});

test("a rejected stage is never clicked twice and the next call hands off immediately", async () => {
  const checkbox = challenge(
    "checkbox",
    { x: 20, y: 20, width: 300, height: 70 },
    { kind: "click", x: 50, y: 55 },
  );
  const state = {
    docId: "doc-1",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [checkbox],
  };
  const { captcha, calls } = realm(() => structuredClone(state));
  const first = await captcha.solve({ timeoutMs: 220, maxStages: 3 });
  assert.equal(first.solved, false);
  assert.equal(first.handoffRequired, true);
  assert.equal(first.reason, "stage-rejected");
  assert.equal(first.blockedStage, "checkbox");
  assert.equal(first.stagesAttempted, 1);
  assert.equal(first.attempts[0].outcome, "rejected");
  assert.equal(calls.clicks.length, 1);
  assert.equal(first.remaining[0].stage, "checkbox");

  const second = await captcha.solve({ timeoutMs: 5000, maxStages: 3 });
  assert.equal(second.solved, false);
  assert.equal(second.handoffRequired, true);
  assert.equal(second.reason, "stage-rejected");
  assert.equal(second.blockedStage, "checkbox");
  assert.equal(second.stagesAttempted, 0);
  assert.equal(calls.clicks.length, 1, "the rejected stage must not be clicked again");
});

test("a changed document resets rejected-stage memory", async () => {
  const checkbox = challenge(
    "checkbox",
    { x: 20, y: 20, width: 300, height: 70 },
    { kind: "click", x: 50, y: 55 },
  );
  let docId = "doc-1";
  const state = () => ({
    docId,
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [checkbox],
  });
  const { captcha, calls } = realm(state);
  await captcha.solve({ timeoutMs: 150 });
  assert.equal(calls.clicks.length, 1);
  docId = "doc-2";
  const afterReload = await captcha.solve({ timeoutMs: 150 });
  assert.equal(afterReload.stagesAttempted, 1);
  assert.equal(calls.clicks.length, 2);
});

test("image-grid and managed stages hand off without any pointer input", async () => {
  const grid = challenge("image-grid", { x: 20, y: 20, width: 180, height: 180 }, null, {
    autoSolvable: false,
    needsVision: true,
  });
  const gridRun = realm({
    docId: "g",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [grid],
  });
  const gridOutcome = await gridRun.captcha.solve({});
  assert.equal(gridOutcome.reason, "needs-vision");
  assert.equal(gridOutcome.handoffRequired, true);
  assert.equal(gridOutcome.solved, false);
  assert.equal(gridOutcome.stagesAttempted, 0);
  assert.equal(gridOutcome.handoff.kind, "captcha");
  assert.equal(gridRun.calls.clicks.length + gridRun.calls.drags.length, 0);

  const managed = challenge("managed-challenge", { x: 0, y: 0, width: 1024, height: 768 }, null, {
    autoSolvable: false,
    needsVision: false,
  });
  const managedRun = realm({
    docId: "m",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [managed],
  });
  const managedOutcome = await managedRun.captcha.solve({});
  assert.equal(managedOutcome.reason, "handoff-required");
  assert.equal(managedOutcome.handoffRequired, true);
  assert.equal(managedRun.calls.clicks.length + managedRun.calls.drags.length, 0);
});

test("three stages can clear within the default cap", async () => {
  const checkbox = challenge(
    "checkbox",
    { x: 20, y: 20, width: 300, height: 70 },
    { kind: "click", x: 50, y: 55 },
  );
  const turnstile = challenge(
    "turnstile",
    { x: 20, y: 110, width: 300, height: 65 },
    { kind: "click", x: 50, y: 142 },
  );
  const slider = challenge(
    "slider",
    { x: 20, y: 200, width: 300, height: 44 },
    {
      kind: "drag",
      from: { x: 40, y: 222 },
      to: { x: 308, y: 222 },
    },
  );
  let state = {
    docId: "doc",
    width: 1024,
    height: 768,
    scrollX: 0,
    scrollY: 0,
    challenges: [checkbox],
  };
  const { captcha, calls } = realm(() => structuredClone(state), {
    click: () => {
      state = {
        ...state,
        challenges: state.challenges[0].stage === "checkbox" ? [turnstile] : [slider],
      };
    },
    drag: () => {
      state = { ...state, challenges: [] };
    },
  });
  const outcome = await captcha.solve({});
  assert.equal(outcome.solved, true);
  assert.equal(outcome.reason, "cleared");
  assert.equal(outcome.stagesAttempted, 3);
  assert.deepEqual(
    outcome.attempts.map((item) => item.stage),
    ["checkbox", "turnstile", "slider"],
  );
  assert.equal(calls.clicks.length, 2);
  assert.equal(calls.drags.length, 1);
});

test("captcha help topic documents inspection, bounded solving and local-only rules", () => {
  assert.ok(HELP_TOPICS.captcha);
  assert.match(HELP_TOPICS.captcha, /captcha\.inspect\(bounds\?\)/);
  assert.match(HELP_TOPICS.captcha, /captcha\.solve\(\{timeoutMs = 45000, maxStages = 3\}\)/);
  assert.match(HELP_TOPICS.captcha, /local-only/);
  assert.match(HELP_TOPICS.captcha, /third-party solving/);
  assert.match(HELP_TOPICS.captcha, /1\.\.3/);
  assert.match(HELP_TOPICS.captcha, /handoffRequired/);
  assert.match(HELP_TOPICS.captcha, /needs-vision/);
});
