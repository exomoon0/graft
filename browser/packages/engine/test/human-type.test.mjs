import assert from "node:assert/strict";
import test from "node:test";

const calls = [];
globalThis.chrome = {
  debugger: {
    sendCommand: async (_debuggee, method, params) => {
      calls.push({ method, params });
      return {};
    },
  },
};

const { typingPlan, planWpm, typeGap, seededRandom, DEFAULT_WPM } =
  await import("../dist/human-type.js");
const human = await import("../dist/native-browser-human-input.js");

let clock = 0;
const slept = [];
human.setHumanInputTiming({
  random: seededRandom(11),
  now: () => clock,
  sleep: async (ms) => {
    slept.push(ms);
    clock += ms;
  },
});

const reset = () => {
  calls.length = 0;
  slept.length = 0;
  clock = 0;
};

test("the default plan averages about 130 words a minute", () => {
  const plan = typingPlan("The quick brown fox jumps over the lazy dog, then keeps going.");
  const wpm = planWpm(plan);
  assert.ok(wpm > 100 && wpm < 160, `${wpm.toFixed(1)} wpm`);
  const mean = plan.reduce((sum, step) => sum + step.delayMs, 0) / plan.length;
  assert.ok(mean >= 75 && mean <= 115, `${mean.toFixed(1)} ms a character`);
  assert.equal(
    plan.map((step) => step.char).join(""),
    "The quick brown fox jumps over the lazy dog, then keeps going.",
  );
});

test("a seed makes the plan repeat exactly; another seed moves it", () => {
  const first = typingPlan("same text every time", { seed: 4 });
  const again = typingPlan("same text every time", { seed: 4 });
  const other = typingPlan("same text every time", { seed: 5 });
  assert.deepEqual(first, again);
  assert.notDeepEqual(first, other);
});

test("word boundaries and punctuation pause longer than letters", () => {
  const inWord = typeGap("a", "b", seededRandom(1));
  const afterSpace = typeGap(" ", "b", seededRandom(1));
  const afterComma = typeGap(",", "b", seededRandom(1));
  assert.ok(afterSpace > inWord, `${afterSpace} vs ${inWord}`);
  assert.ok(afterComma > afterSpace, `${afterComma} vs ${afterSpace}`);
});

test("a slower words-a-minute setting stretches every gap", () => {
  const fast = typingPlan("hello there", { wpm: DEFAULT_WPM, seed: 3 });
  const slow = typingPlan("hello there", { wpm: 65, seed: 3 });
  const total = (plan) => plan.reduce((sum, step) => sum + step.delayMs, 0);
  assert.ok(total(slow) > total(fast) * 1.6);
  assert.ok(planWpm(slow) > 50 && planWpm(slow) < 80, `${planWpm(slow).toFixed(1)} wpm`);
});

test("person-paced typing sends real key events, one gap per character after the first", async () => {
  reset();
  await human.humanType({ tabId: 51 }, "Hi there", { pace: true, seed: 2 });
  assert.equal(
    calls.filter((call) => call.method === "Input.insertText").length,
    0,
    "no bulk insert",
  );
  assert.equal(calls.filter((call) => call.params?.type === "keyDown").length, 8);
  // One gap between characters (7) plus one 35-85 ms key dwell per character (8).
  assert.equal(slept.length, 15);
  assert.ok(
    slept.every((ms) => ms >= 35 && ms < 600),
    JSON.stringify(slept),
  );
});

test("fast typing stays one insertion with no waits", async () => {
  reset();
  await human.humanType({ tabId: 52 }, "hello world");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["Input.insertText"],
  );
  assert.equal(slept.length, 0);
});

test("an already-aborted signal sends nothing", async () => {
  reset();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    human.humanType({ tabId: 53 }, "never typed", { pace: true, signal: controller.signal }),
    /abort|TYPING_ABORTED/i,
  );
  assert.equal(calls.length, 0);
});

test("aborting mid-word stops cleanly without finishing the text", async () => {
  reset();
  const controller = new AbortController();
  let sleeps = 0;
  human.setHumanInputTiming({
    random: seededRandom(9),
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      sleeps += 1;
      if (sleeps === 2) controller.abort();
    },
  });
  try {
    await assert.rejects(
      human.humanType({ tabId: 54 }, "a long value that should stop early", {
        pace: true,
        signal: controller.signal,
      }),
      /abort|TYPING_ABORTED/i,
    );
    const downs = calls.filter((call) => call.params?.type === "keyDown").length;
    assert.ok(downs >= 2 && downs < 20, `${downs} keys`);
  } finally {
    human.setHumanInputTiming({
      random: seededRandom(11),
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
  }
});
