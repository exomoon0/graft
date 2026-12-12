// A dead stored tab used to trip the per-way breaker for about an hour, persisted in the
// ability file, with no way to clear it short of forgetting the ability. Tab-lost failures
// must not count toward the breaker, a read that loses its tab retries once on a fresh tab,
// and the breaker has a reset surface. A non-action remix part that loses its tab also
// retries once.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as abilities from "../dist/abilities.js";
import { readAbility, runAbility, saveAbility, testAbility } from "../dist/abilities.js";
import * as statsModule from "../dist/ability-stats.js";
import { runRemix, saveRemix } from "../dist/remixes.js";

const { withRunStats, inBackoff, orderWays, wayId } = statsModule;
const resetWayBackoffs = statsModule.resetWayBackoffs;
const resetAbilityStats = abilities.resetAbilityStats;

async function withHome(run) {
  const root = await mkdtemp(join(tmpdir(), "stale-tab-breaker-"));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  try {
    return await run(root);
  } finally {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
}

const SCRIPT_WAY = {
  kind: "script",
  runtime: "page",
  code: "async (page, bu, inputs) => [{ title: inputs.q }]",
};

function base(overrides = {}) {
  const now = new Date().toISOString();
  return {
    name: "search",
    site: "example.com",
    kind: "read",
    inputs: { type: "object", properties: { q: { type: "string" } } },
    ways: [SCRIPT_WAY],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "agent",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const LOST = "TARGET_LOST: tab 99 is not open; browser.tabs() lists open tabs";

test("tab-lost failures do not count toward the breaker; other failures still do", () => {
  const now = new Date().toISOString();
  let lost = { runs: 0, failures: 0 };
  for (let i = 0; i < 3; i++)
    lost = withRunStats(lost, false, [{ way: SCRIPT_WAY, ok: false, ms: 1, error: LOST }], now);
  const lostWay = lost.ways[wayId(SCRIPT_WAY)];
  assert.equal(lostWay.failures, 0, "a lost tab never increments the failure count");
  assert.equal(lostWay.retryAt, undefined, "a lost tab never sets a retry time");
  assert.equal(inBackoff(lostWay, Date.now()), false);

  let genuine = { runs: 0, failures: 0 };
  for (let i = 0; i < 3; i++)
    genuine = withRunStats(
      genuine,
      false,
      [{ way: SCRIPT_WAY, ok: false, ms: 1, error: "HTTP 500" }],
      now,
    );
  const genuineWay = genuine.ways[wayId(SCRIPT_WAY)];
  assert.equal(genuineWay.failures, 3);
  assert.ok(genuineWay.retryAt, "genuine failures still trip the breaker");
  assert.equal(inBackoff(genuineWay, Date.now()), true);
});

test("resetting way backoffs clears failures and retry times, keeps runs and shapes", () => {
  assert.equal(typeof resetWayBackoffs, "function", "ability-stats exposes a backoff reset");
  const now = new Date().toISOString();
  const tripped = {
    runs: 9,
    failures: 3,
    ways: {
      [wayId(SCRIPT_WAY)]: {
        runs: 3,
        failures: 3,
        retryAt: new Date(Date.now() + 3_600_000).toISOString(),
        p50Ms: 42,
        shape: { type: "array" },
        lastOkAt: now,
      },
    },
  };
  const cleared = resetWayBackoffs(tripped);
  const way = cleared.ways[wayId(SCRIPT_WAY)];
  assert.equal(way.failures, 0);
  assert.equal(way.retryAt, undefined);
  assert.equal(way.runs, 3, "run history is kept");
  assert.equal(way.p50Ms, 42, "latency is kept");
  assert.deepEqual(way.shape, { type: "array" }, "the learned shape is kept");
  assert.equal(cleared.failures, 0);
  assert.equal(
    orderWays({ ...base(), stats: cleared }).held.length,
    0,
    "nothing is held back after a reset",
  );
});

test("a read that loses its tab retries once and never trips the breaker", () =>
  withHome(async () => {
    await saveAbility(base(), { check: false });
    let calls = 0;
    let lost = true;
    const host = {
      script: async () => {
        calls++;
        if (lost) throw new Error(LOST);
        return [{ title: "tea" }];
      },
    };
    for (let run = 0; run < 3; run++)
      await assert.rejects(
        runAbility("example.com", "search", { q: "tea" }, { host }),
        /TARGET_LOST/,
      );
    assert.equal(calls, 6, "each run tries the way, then retries it once on a fresh tab");

    const stored = await readAbility("example.com", "search");
    const way = stored.stats.ways[wayId(SCRIPT_WAY)];
    assert.equal(way.failures, 0, "three tab-lost runs left no breaker failures");
    assert.equal(way.retryAt, undefined);

    lost = false;
    const answer = await runAbility("example.com", "search", { q: "tea" }, { host });
    assert.deepEqual(answer.result, [{ title: "tea" }], "the way is not held back by a breaker");
  }));

test("a tab lost on the first try succeeds on the fresh-tab retry", () =>
  withHome(async () => {
    await saveAbility(base(), { check: false });
    let calls = 0;
    const host = {
      script: async () => {
        calls++;
        if (calls === 1) throw new Error(LOST);
        return [{ title: "coffee" }];
      },
    };
    const answer = await runAbility("example.com", "search", { q: "coffee" }, { host });
    assert.equal(calls, 2);
    assert.deepEqual(answer.result, [{ title: "coffee" }]);
  }));

test("abilities reset clears a tripped breaker without forgetting the ability", () =>
  withHome(async () => {
    assert.equal(typeof resetAbilityStats, "function", "abilities exposes a stats reset");
    const retryAt = new Date(Date.now() + 3_600_000).toISOString();
    await saveAbility(
      base({
        stats: {
          runs: 4,
          failures: 3,
          lastOkAt: new Date().toISOString(),
          ways: { [wayId(SCRIPT_WAY)]: { runs: 3, failures: 3, retryAt, p50Ms: 42 } },
        },
      }),
      { check: false },
    );
    const reset = await resetAbilityStats("example.com", "search");
    assert.ok(reset, "the ability still exists after the reset");
    const stored = await readAbility("example.com", "search");
    assert.equal(stored.stats.failures, 0);
    const way = stored.stats.ways[wayId(SCRIPT_WAY)];
    assert.equal(way.failures, 0);
    assert.equal(way.retryAt, undefined);
    assert.equal(way.p50Ms, 42, "latency history survives the reset");
  }));

test("abilities test runs past a tripped breaker and a pass clears it", () =>
  withHome(async () => {
    const retryAt = new Date(Date.now() + 3_600_000).toISOString();
    await saveAbility(
      base({
        tests: [{ inputs: { q: "tea" } }, { inputs: { q: "coffee" } }],
        stats: {
          runs: 4,
          failures: 3,
          ways: { [wayId(SCRIPT_WAY)]: { runs: 3, failures: 3, retryAt } },
        },
      }),
      { check: false },
    );
    const host = { script: async (_code, inputs) => [{ title: inputs.q }] };
    const report = await testAbility("example.com", "search", { host });
    assert.equal(report.ok, true, "the test is not blocked by the breaker");
    const stored = await readAbility("example.com", "search");
    const way = stored.stats.ways[wayId(SCRIPT_WAY)];
    assert.equal(way.failures, 0, "a passing test clears the breaker failures");
    assert.equal(way.retryAt, undefined);
  }));

test("a non-action remix part retries once when its tab is lost", () =>
  withHome(async () => {
    await saveAbility(base(), { check: false });
    await saveAbility(base({ name: "prices", site: "other.example" }), { check: false });
    await saveRemix({
      name: "both",
      pattern: "aggregate",
      parts: [
        { site: "example.com", ability: "search", label: "A" },
        { site: "other.example", ability: "prices", label: "B" },
      ],
    });
    let attempts = 0;
    const runner = async (site) => {
      if (site === "example.com") {
        attempts++;
        if (attempts === 1) throw new Error(LOST);
        return { result: [{ title: "tea" }] };
      }
      return { result: [{ title: "pen" }] };
    };
    const run = await runRemix("both", runner);
    assert.equal(attempts, 2, "the lost part ran again");
    assert.deepEqual(
      run.parts.map((part) => part.ok),
      [true, true],
    );
    assert.equal(run.view.length, 2);
  }));
