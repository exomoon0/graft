// Scroll-settle for post-action waits: after a click, fill, scroll or wheel, the page may
// still be gliding (a smooth scroll, an anchor jump, a carousel). Screenshots and state
// reads taken mid-glide land on moving content, so actions wait for a scroll-quiet window
// (150 ms with no position change, 3 s cap) probed in an isolated world. The main settle
// loop in native-browser-navigation.ts carries the same rule via the quiet probe's scroll
// idle time; this helper is the standalone version for the paths that only moved scroll.
import { evalIsolated } from "./cdp/isolated-world.js";

/** How long scroll must sit still before the page counts as settled. */
export const SCROLL_QUIET_MS = 150;
/** Longest a post-action scroll wait runs before the action returns anyway. */
export const SCROLL_SETTLE_CAP_MS = 3_000;

export interface ScrollWaitRecord<T = unknown> {
  outcome: "quiet" | "cap";
  waitedMs: number;
  polls: number;
  /** The last sample taken, when the probe ever answered. */
  last?: T;
}

export interface ScrollQuietOptions {
  quietMs?: number;
  capMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How a sample is compared; defaults to JSON of the sample. */
  keyOf?: (sample: unknown) => string;
}

/**
 * Polls `probe` until the sampled position holds still for `quietMs` (default 150 ms) or
 * `capMs` (default 3 s) runs out. A null sample is "unknown": it counts as a poll but never
 * as movement, so an unreachable tab settles by cap instead of throwing into the action.
 * Probe throws propagate, except through probeWindowScroll which answers null instead.
 */
export async function waitForScrollQuiet<T>(
  probe: () => Promise<T | null>,
  options: ScrollQuietOptions = {},
): Promise<ScrollWaitRecord<T>> {
  const quietMs = Math.max(0, options.quietMs ?? SCROLL_QUIET_MS);
  const capMs = Math.max(quietMs, options.capMs ?? SCROLL_SETTLE_CAP_MS);
  const pollMs = Math.max(10, options.pollMs ?? 50);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const keyOf = options.keyOf ?? ((sample: unknown) => JSON.stringify(sample) ?? "");
  const started = now();
  let polls = 0;
  let last: T | undefined;
  let lastKey: string | undefined;
  let lastMovedAt = started;
  for (;;) {
    const sample = await probe();
    polls += 1;
    const at = now();
    if (sample !== null && sample !== undefined) {
      const key = keyOf(sample);
      if (key !== lastKey) {
        lastKey = key;
        lastMovedAt = at;
      }
      last = sample;
    }
    if (at - lastMovedAt >= quietMs && last !== undefined)
      return { outcome: "quiet", waitedMs: at - started, polls, last };
    if (at - started >= capMs)
      return {
        outcome: "cap",
        waitedMs: at - started,
        polls,
        ...(last !== undefined ? { last } : {}),
      };
    await sleep(Math.min(pollMs, capMs - (at - started)));
  }
}

/** Window scroll position in the tab's isolated world; null when it cannot be read. */
export const WINDOW_SCROLL_EXPRESSION = `(() => {
  const el = document.scrollingElement || document.documentElement;
  return { x: Math.round(window.scrollX || el.scrollLeft || 0), y: Math.round(window.scrollY || el.scrollTop || 0) };
})()`;

export interface WindowScrollSample {
  x: number;
  y: number;
}

/** One window-scroll sample, or null when the tab cannot answer. Never throws. */
export async function probeWindowScroll(
  debuggee: chrome.debugger.Debuggee,
): Promise<WindowScrollSample | null> {
  const result = (await evalIsolated(
    debuggee,
    { expression: WINDOW_SCROLL_EXPRESSION, returnByValue: true, silent: true },
    { label: "scrollSettle", ms: 1_000 },
  ).catch(() => undefined)) as { result?: { value?: WindowScrollSample } } | undefined;
  const value = result?.result?.value;
  if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return null;
  return { x: value.x, y: value.y };
}

export const SCROLL_SETTLE_FRAMES = 2;
export const SCROLL_SETTLE_FRAME_TIMEOUT_MS = 120;

export function scrollFramesExpression(
  frames = SCROLL_SETTLE_FRAMES,
  timeoutMs = SCROLL_SETTLE_FRAME_TIMEOUT_MS,
): string {
  const count = Math.max(0, Math.min(4, Math.floor(frames)));
  const cap = Math.max(16, Math.min(500, Math.floor(timeoutMs)));
  return `new Promise((resolve) => {
    let left = ${count};
    let done = false;
    const finish = (settled) => { if (done) return; done = true; clearTimeout(timer); resolve(settled); };
    const timer = setTimeout(() => finish(false), ${cap});
    const tick = () => {
      if (left-- <= 0) return finish(true);
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
      else finish(true);
    };
    tick();
  })`;
}

/**
 * Waits up to `frames` (default 2) animation frames after an instant programmatic scroll so
 * layout reflow finishes before click coordinates are measured. Bounded by `timeoutMs` so
 * hidden or throttled tabs never stall.
 */
export async function settleScrollFrames(
  debuggee: chrome.debugger.Debuggee,
  options: { frames?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const frames = options.frames ?? SCROLL_SETTLE_FRAMES;
  const timeoutMs = options.timeoutMs ?? SCROLL_SETTLE_FRAME_TIMEOUT_MS;
  if (frames <= 0) return true;
  const result = (await evalIsolated(
    debuggee,
    {
      expression: scrollFramesExpression(frames, timeoutMs),
      awaitPromise: true,
      returnByValue: true,
      silent: true,
    },
    { label: "scrollSettleFrames", ms: timeoutMs + 250 },
  ).catch(() => undefined)) as { result?: { value?: boolean } } | undefined;
  return result?.result?.value === true;
}

/**
 * Forces a lightweight layout/compositor hit-test sync inside an OOPIF after scrolling so
 * Chromium's compositor updates hit-test regions before pointer coordinates are sampled.
 */
export function oopifHitTestSyncExpression(timeoutMs = SCROLL_SETTLE_FRAME_TIMEOUT_MS): string {
  const cap = Math.max(16, Math.min(500, Math.floor(timeoutMs)));
  return `new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => finish(false), ${cap});
    const el = document.scrollingElement || document.documentElement;
    if (el) void el.getBoundingClientRect();
    if (document.body) void document.body.getBoundingClientRect();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(() => finish(true)));
    } else {
      finish(true);
    }
  })`;
}

export async function syncOopifHitTest(
  debuggee: chrome.debugger.Debuggee,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? SCROLL_SETTLE_FRAME_TIMEOUT_MS;
  const result = (await evalIsolated(
    debuggee,
    {
      expression: oopifHitTestSyncExpression(timeoutMs),
      awaitPromise: true,
      returnByValue: true,
      silent: true,
    },
    { label: "oopifHitTestSync", ms: timeoutMs + 250 },
  ).catch(() => undefined)) as { result?: { value?: boolean } } | undefined;
  return result?.result?.value === true;
}
