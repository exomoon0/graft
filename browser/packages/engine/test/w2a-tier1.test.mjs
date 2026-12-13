// Wave 2-A Tier 1: DevTools Overlay highlight, 3-way bot-challenge classifier, triangular
// keystroke dwell, active-tab focus gate, 25 s Page.enable, post-action scroll-settle.
// Unit-level with mock CDP; Chrome e2e for these paths is CI's (see PR body).
import assert from "node:assert/strict";
import test from "node:test";

const sent = [];
const events = [];
const sink = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
let tabActive = true;
let hangPageEnableOnce = false;
let hangDomainEnable = false;

globalThis.chrome = {
  debugger: {
    sendCommand: async (_debuggee, method, params) => {
      sent.push({ method, params });
      events.push(["send", method, params?.type]);
      if (hangDomainEnable && method.endsWith(".enable") && method !== "Page.enable")
        return new Promise(() => undefined);
      if (method === "Page.enable" && hangPageEnableOnce) {
        hangPageEnableOnce = false;
        // Outlasts the scaled 500 ms limit, then answers late (the tab's single-flight frees).
        return new Promise((resolve) => setTimeout(() => resolve({}), 800));
      }
      if (method === "Page.getLayoutMetrics")
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "f1", url: "https://example.test/" } } };
      return {};
    },
    attach: async () => undefined,
    detach: async () => undefined,
    getTargets: async () => [],
    onDetach: sink(),
    onEvent: sink(),
  },
  tabs: {
    get: async (id) => ({
      id,
      active: tabActive,
      discarded: false,
      status: "complete",
      url: "https://example.test/",
    }),
    onRemoved: sink(),
    onReplaced: sink(),
    onActivated: sink(),
    onUpdated: sink(),
    onCreated: sink(),
    onAttached: sink(),
  },
  action: {
    setBadgeText: async () => undefined,
    setBadgeBackgroundColor: async () => undefined,
    setTitle: async () => undefined,
  },
  storage: {
    session: { get: async () => ({}), set: async () => undefined },
    local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
  },
  downloads: { onCreated: sink() },
  runtime: {
    onInstalled: sink(),
    onStartup: sink(),
    onMessage: sink(),
    getURL: (path) => `chrome-extension://graft/${path}`,
    sendMessage: async () => undefined,
  },
  scripting: { executeScript: async () => [] },
  alarms: { create() {}, onAlarm: sink() },
  windows: { get: async () => ({ focused: true, state: "normal" }) },
};

const { configureEngine, engineConfig } = await import("../dist/engine-config.js");
const { keystrokeDwellMs, seededRandom, typingPlan, KEY_DWELL_MIN_MS, KEY_DWELL_MAX_MS } =
  await import("../dist/human-type.js");
const human = await import("../dist/native-browser-human-input.js");
const { classifyBotChallenge, waitOutBotChallenge } = await import("../dist/bot-challenge.js");
const { flashHighlight, overlayHighlightParams, OVERLAY_FLASH_MS } =
  await import("../dist/cdp/overlay-highlight.js");
const { beginLazyDomain, DOMAIN_ENABLE_TIMEOUT_MS } = await import("../dist/cdp/domains.js");
const { recent } = await import("../dist/cdp/send.js");
const session = await import("../dist/native-browser-session.js");
const { waitForScrollQuiet, SCROLL_QUIET_MS, SCROLL_SETTLE_CAP_MS } =
  await import("../dist/scroll-settle.js");

configureEngine({ hideAgentCursor: async () => true, agentGlow: async () => false });
human.setHumanInputEnabled(false);

test.beforeEach(() => {
  sent.length = 0;
  events.length = 0;
});

// --- Triangular dwell (item 3) ---

test("keystroke dwell is triangular within 35-85 ms and peaks in the middle", () => {
  const random = seededRandom(7);
  const draws = Array.from({ length: 20_000 }, () => keystrokeDwellMs(random));
  assert.ok(draws.every((d) => d >= KEY_DWELL_MIN_MS && d <= KEY_DWELL_MAX_MS));
  const mean = draws.reduce((a, b) => a + b, 0) / draws.length;
  assert.ok(mean > 56 && mean < 64, `mean ${mean.toFixed(1)} near the 60 ms middle`);
  const low = draws.filter((d) => d < 42).length;
  const mid = draws.filter((d) => d >= 55 && d <= 65).length;
  assert.ok(mid > low * 2, "middle draws dominate the tails (triangular, not uniform)");
  assert.equal(KEY_DWELL_MIN_MS, 35);
  assert.equal(KEY_DWELL_MAX_MS, 85);
});

test("the typing plan carries a seeded dwell per character", () => {
  const plan = typingPlan("hello world", { seed: 3 });
  assert.ok(plan.every((step) => step.dwellMs >= 35 && step.dwellMs <= 85));
  assert.deepEqual(typingPlan("hello world", { seed: 3 }), plan, "same seed, same dwells");
});

test("human typing holds each key down between keyDown and keyUp; fast keys do not", async () => {
  let clock = 0;
  human.setHumanInputTiming({
    random: seededRandom(5),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      events.push(["sleep", ms]);
    },
  });
  try {
    await human.humanType({ tabId: 7101 }, "ab", { pace: true, seed: 2 });
    const kinds = events.map((e) => (e[0] === "sleep" ? "sleep" : e[2]));
    const firstDown = kinds.indexOf("keyDown");
    const firstUp = kinds.indexOf("keyUp");
    assert.ok(firstDown >= 0 && firstUp > firstDown, JSON.stringify(kinds));
    const between = events.slice(firstDown + 1, firstUp);
    assert.equal(between.length, 1, "exactly the dwell sleep sits between down and up");
    assert.ok(between[0][1] >= 35 && between[0][1] <= 85, `dwell ${between[0][1]} ms`);

    events.length = 0;
    await human.humanType({ tabId: 7102 }, "ab", { keys: true });
    assert.equal(
      events.filter((e) => e[0] === "sleep").length,
      0,
      "the fast keys path keeps no dwells",
    );
  } finally {
    human.setHumanInputTiming();
  }
});

// --- Overlay highlight (item 1) ---

test("overlay params carry the box quad and flash hides after 1.3 s", async () => {
  const box = { x: 10, y: 20, width: 30, height: 40 };
  assert.deepEqual(overlayHighlightParams(box), {
    quads: [{ x: 10, y: 20, width: 30, height: 40 }],
    showBeyondViewport: true,
  });
  const calls = [];
  let scheduled = null;
  const shown = await flashHighlight({ tabId: 71 }, box, {
    sendFn: async (_d, method, params) => calls.push({ method, params }),
    schedule: (run, ms) => {
      scheduled = { run, ms };
    },
  });
  assert.equal(shown, true);
  assert.equal(calls[0].method, "Overlay.enable");
  assert.equal(calls[1].method, "Overlay.highlightRect");
  assert.deepEqual(calls[1].params.quads, [{ x: 10, y: 20, width: 30, height: 40 }]);
  assert.equal(scheduled.ms, OVERLAY_FLASH_MS);
  assert.equal(OVERLAY_FLASH_MS, 1_300);
  scheduled.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.at(-1).method, "Overlay.hideHighlight");
});

test("overlay flash falls back cleanly when the domain is unavailable or the box is bad", async () => {
  let scheduled = false;
  const failing = async () => {
    throw new Error("Overlay domain not available");
  };
  assert.equal(
    await flashHighlight(
      { tabId: 72 },
      { x: 0, y: 0, width: 5, height: 5 },
      {
        sendFn: failing,
        schedule: () => {
          scheduled = true;
        },
      },
    ),
    false,
  );
  assert.equal(scheduled, false, "nothing was shown, so nothing is hidden later");
  let called = false;
  assert.equal(
    await flashHighlight(
      { tabId: 72 },
      { x: 0, y: 0, width: 0, height: 5 },
      {
        sendFn: async () => {
          called = true;
        },
      },
    ),
    false,
  );
  assert.equal(called, false);
});

test("Overlay is a lazy domain: its enable precedes the first highlight call", async () => {
  sent.length = 0;
  await beginLazyDomain({ tabId: 7199 }, "Overlay.highlightRect");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(
    sent.some((call) => call.method === "Overlay.enable"),
    JSON.stringify(sent),
  );
});

test("a hung Overlay command is abandoned at the bound instead of wedging the tab", async () => {
  const started = Date.now();
  const shown = await flashHighlight(
    { tabId: 73 },
    { x: 0, y: 0, width: 5, height: 5 },
    {
      timeoutMs: 50,
      sendFn: () => new Promise(() => undefined),
    },
  );
  assert.equal(shown, false);
  assert.ok(Date.now() - started < 1_000, "the flash gave up instead of pending forever");
});

test("a lazy domain enable that never answers times out instead of pending forever", async () => {
  assert.equal(DOMAIN_ENABLE_TIMEOUT_MS, 10_000);
  hangDomainEnable = true;
  sent.length = 0;
  const started = Date.now();
  const work = beginLazyDomain({ tabId: 7298 }, "Accessibility.getFullAXTree");
  assert.ok(work, "the enable started");
  await work;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 9_900 && elapsed < 13_000, `enable bounded at ~10 s, took ${elapsed} ms`);
  hangDomainEnable = false;
  await beginLazyDomain({ tabId: 7298 }, "Accessibility.getFullAXTree");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(
    sent.filter((call) => call.method === "Accessibility.enable").length,
    2,
    "the timed-out enable stayed unmarked and retried",
  );
});

// --- Bot-challenge classifier (item 2) ---

const passivePage = {
  url: "https://shop.example/",
  title: "Just a moment...",
  heading: "",
  textSample: "Checking your browser before accessing shop.example.",
  textLength: 52,
  httpStatus: 200,
};

test("a silent check is non-interactive; a widget or press-and-hold is interactive", () => {
  assert.equal(classifyBotChallenge(passivePage).kind, "non-interactive");
  assert.equal(classifyBotChallenge({ ...passivePage, captchaWidget: true }).kind, "interactive");
  assert.equal(
    classifyBotChallenge({
      title: "Check",
      textSample: "Press and hold the button to continue.",
      textLength: 40,
    }).kind,
    "interactive",
  );
});

test("a hard refusal on a short page is block; the same words in a long article are none", () => {
  assert.equal(
    classifyBotChallenge({ title: "Access denied", textSample: "Access denied", textLength: 13 })
      .kind,
    "block",
  );
  assert.equal(
    classifyBotChallenge({ title: "Shop", textLength: 10, textSample: "", httpStatus: 403 }).kind,
    "block",
  );
  const article = {
    title: "Why sites say access denied",
    heading: "Access denied and Cloudflare, explained",
    textSample: "access denied cloudflare captcha press and hold ".repeat(4),
    textLength: 9000,
  };
  assert.equal(classifyBotChallenge(article).kind, "none");
});

test("a lone vendor on a short page is a silent non-interactive check", () => {
  const result = classifyBotChallenge({
    title: "Shop",
    textLength: 120,
    textSample: "Loading the shop front.",
    cookies: "cf_clearance=abc; session=1",
  });
  assert.equal(result.kind, "non-interactive");
  assert.ok(result.vendors.includes("cloudflare"));
});

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms), at: () => t };
}

test("waitOutBotChallenge waits out a passive check within the bound, then clears", async () => {
  const clock = fakeClock();
  const pages = [
    passivePage,
    passivePage,
    { title: "Shop", textLength: 900, textSample: "Deals." },
  ];
  const result = await waitOutBotChallenge(async () => pages.shift() ?? pages.at(-1), {
    now: clock.now,
    sleep: clock.sleep,
    intervalMs: 500,
  });
  assert.equal(result.outcome, "cleared");
  assert.equal(result.polls, 3);
});

test("waitOutBotChallenge hands off at once on interactive, and stops on block", async () => {
  const clock = fakeClock();
  const interactive = await waitOutBotChallenge(
    async () => ({ ...passivePage, captchaWidget: true }),
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(interactive.outcome, "interactive");
  assert.equal(interactive.handoff.reason, "captcha");
  assert.equal(interactive.handoff.resume, "when-cleared");
  assert.equal(interactive.polls, 1, "no waiting once a person is needed");

  const blocked = await waitOutBotChallenge(
    async () => ({ title: "Access denied", textLength: 13, textSample: "Access denied" }),
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.handoff, undefined, "a block does not hand off; it stops retries");
  assert.equal(blocked.polls, 1);
});

test("waitOutBotChallenge is bounded: a stuck passive check times out at 15 s", async () => {
  const clock = fakeClock();
  const result = await waitOutBotChallenge(async () => passivePage, {
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(result.outcome, "timeout");
  assert.equal(result.waitedMs, 15_000);
});

// --- Focus gate + Page.enable (items 4, 6) ---

test("tabActiveForFocus reads the tab's active flag and fails open when unknown", async () => {
  tabActive = false;
  assert.equal(await session.tabActiveForFocus(7201), false);
  tabActive = true;
  assert.equal(await session.tabActiveForFocus(7201), true);
  const get = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async () => {
    throw new Error("No tab with given id");
  };
  try {
    assert.equal(await session.tabActiveForFocus(7201), true, "unknown tabs fail open");
  } finally {
    globalThis.chrome.tabs.get = get;
  }
});

test("Page.enable at attach carries the 25 s timeout", async () => {
  assert.equal(session.PAGE_ENABLE_TIMEOUT_MS, 25_000);
  engineConfig.cdpLimitFactor = 0.02;
  hangPageEnableOnce = true;
  const tabId = 7299;
  try {
    // The first enable times out at the scaled limit, wakes the tab, and the retry meets the
    // still-held single flight: attach fails clean instead of hanging.
    await assert.rejects(session.ensureBrowserAttachment(tabId, "chat-w2a"), /TAB_UNRESPONSIVE/);
  } finally {
    engineConfig.cdpLimitFactor = 1;
  }
  const enable = recent(tabId).filter((row) => row.method === "Page.enable" && row.ms > 0);
  assert.ok(enable.length >= 1, "the enable was sent");
  assert.equal(enable[0].ms, 500, "25 s at the test scale factor of 0.02");
});

// --- Scroll-settle (item 7) ---

function scrollClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

test("scroll-quiet settles after 150 ms still; a moving page waits; the cap binds at 3 s", async () => {
  assert.equal(SCROLL_QUIET_MS, 150);
  assert.equal(SCROLL_SETTLE_CAP_MS, 3_000);

  const still = scrollClock();
  const quiet = await waitForScrollQuiet(async () => ({ x: 0, y: 100 }), {
    now: still.now,
    sleep: still.sleep,
    pollMs: 50,
  });
  assert.equal(quiet.outcome, "quiet");
  assert.equal(quiet.waitedMs, 150);

  const movingClock = scrollClock();
  const glide = await waitForScrollQuiet(
    async () => ({ x: 0, y: movingClock.now() < 200 ? movingClock.now() : 200 }),
    { now: movingClock.now, sleep: movingClock.sleep, pollMs: 50 },
  );
  assert.equal(glide.outcome, "quiet");
  assert.ok(glide.waitedMs >= 350, `waited out the glide: ${glide.waitedMs} ms`);
  assert.deepEqual(glide.last, { x: 0, y: 200 });

  const cappedClock = scrollClock();
  const capped = await waitForScrollQuiet(async () => ({ x: 0, y: cappedClock.now() }), {
    now: cappedClock.now,
    sleep: cappedClock.sleep,
    pollMs: 50,
    capMs: 300,
  });
  assert.equal(capped.outcome, "cap");
  assert.equal(capped.waitedMs, 300);

  const blindClock = scrollClock();
  const blind = await waitForScrollQuiet(async () => null, {
    now: blindClock.now,
    sleep: blindClock.sleep,
    pollMs: 50,
    capMs: 200,
  });
  assert.equal(blind.outcome, "cap", "an unreadable tab settles by cap, never throws");
  assert.equal(blind.last, undefined);
});
