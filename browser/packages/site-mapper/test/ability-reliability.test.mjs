import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { abilityDirectory, runAbility, saveAbility } from "../dist/abilities.js";
import { readBack } from "../dist/ability-writes.js";
import { missingExpectations, testAbilityCases } from "../dist/ability-contract.js";

async function withHome(run) {
  const root = await mkdtemp(join(tmpdir(), "ability-reliability-"));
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

function ability(overrides = {}) {
  const now = new Date().toISOString();
  return {
    name: "search",
    site: "example.com",
    kind: "read",
    inputs: { type: "object", properties: { q: { type: "string" } } },
    ways: [{ kind: "api", operation: "search", params: { q: "{{inputs.q}}" } }],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "agent",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("expect checks the field name and exact value, never a substring elsewhere", async () => {
  assert.deepEqual(missingExpectations({ count: 11 }, { count: 1 }), ["count"]);
  assert.deepEqual(missingExpectations({ total: 1 }, { count: 1 }), ["count"]);
  assert.deepEqual(missingExpectations([{ count: 1, extra: true }], { count: 1 }), []);
  const report = await testAbilityCases(
    {
      kind: "read",
      name: "totals",
      site: "example.com",
      ways: [],
      tests: [{ inputs: { q: "a" }, expect: { count: 1 } }],
    },
    async () => ({ count: 11 }),
  );
  assert.equal(report.ok, false);
  assert.deepEqual(report.cases[0].missing, ["count"]);
  const back = await readBack(
    { ability: "read", expect: { count: 1 } },
    {},
    async () => ({ count: 11 }),
    (value) => value,
  );
  assert.equal(back.ok, false);
  assert.deepEqual(back.missing, ["count"]);
});

test("a check with a missing or non-numeric field fails instead of passing silently", async () => {
  await withHome(async () => {
    await saveAbility(
      ability({
        name: "flights",
        inputs: { type: "object", properties: { max: { type: "number" } } },
        ways: [{ kind: "api", operation: "flights", params: { max: "{{inputs.max}}" } }],
        options: { checks: [{ input: "max", field: "price", op: "lte" }] },
      }),
    );
    for (const rows of [[{ title: "no price" }], [{ price: "N/A" }], [{ price: null }]]) {
      await assert.rejects(
        runAbility("example.com", "flights", { max: 300 }, { host: { call: async () => rows } }),
        /INPUT_NOT_APPLIED/,
      );
    }
  });
});

test("an unsupported check operator is named rather than treated as an ignored filter", async () => {
  await withHome(async () => {
    await saveAbility(
      ability({
        name: "between",
        inputs: { type: "object", properties: { max: { type: "number" } } },
        ways: [{ kind: "api", operation: "flights", params: { max: "{{inputs.max}}" } }],
        options: { checks: [{ input: "max", field: "price", op: "between" }] },
      }),
    );
    await assert.rejects(
      runAbility(
        "example.com",
        "between",
        { max: 300 },
        {
          host: { call: async () => [{ price: 10 }] },
        },
      ),
      /ABILITY_CHECK_INVALID: between check 1 uses unsupported op "between"/,
    );
  });
});

test("a stale write-key lock is recovered instead of wedging every write", async () => {
  await withHome(async () => {
    await saveAbility(
      ability({
        name: "order",
        kind: "write",
        inputs: { type: "object", properties: { item: { type: "string" } } },
        ways: [{ kind: "api", operation: "order", params: { item: "{{inputs.item}}" } }],
      }),
    );
    const lock = join(abilityDirectory("example.com"), ".write-keys.lock");
    await mkdir(lock, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    let calls = 0;
    const run = await runAbility(
      "example.com",
      "order",
      { item: "tea" },
      {
        host: {
          call: async () => {
            calls += 1;
            return { ok: true };
          },
        },
      },
    );
    assert.equal(run.write.write_status, "applied");
    assert.equal(calls, 1);
  });
});

test("a legacy options.write ability does not replay saved output without an explicit key", async () => {
  await withHome(async () => {
    await saveAbility(
      ability({
        name: "order",
        kind: "write",
        inputs: { type: "object", properties: { item: { type: "string" } } },
        ways: [{ kind: "api", operation: "order", params: { item: "{{inputs.item}}" } }],
        options: { write: { operation: "order" } },
      }),
      { check: false },
    );
    let calls = 0;
    const host = {
      call: async () => {
        calls += 1;
        return { ok: true, order: calls };
      },
    };
    await runAbility("example.com", "order", { item: "tea" }, { host });
    const second = await runAbility("example.com", "order", { item: "tea" }, { host });
    assert.equal(calls, 2);
    assert.equal(second.write.replayed, undefined);
    assert.equal(second.result.order, 2);
  });
});

test("implicit write keys treat reordered inputs as the same multi-step write", async () => {
  await withHome(async () => {
    await saveAbility(
      ability({
        name: "multi",
        kind: "write",
        inputs: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
        },
        ways: [
          {
            kind: "api",
            operations: [
              { operation: "hold", params: { a: "{{inputs.a}}" } },
              { operation: "order", params: { b: "{{inputs.b}}" } },
            ],
          },
        ],
      }),
    );
    let calls = 0;
    const host = {
      call: async () => {
        calls += 1;
        return { ok: true };
      },
    };
    const first = await runAbility("example.com", "multi", { a: "1", b: "2" }, { host });
    assert.equal(first.write.write_status, "applied");
    assert.equal(calls, 2);
    await assert.rejects(
      runAbility("example.com", "multi", { b: "2", a: "1" }, { host }),
      /WRITE_ALREADY_RECORDED/,
    );
    assert.equal(calls, 2, "the reordered call is fenced before any step");
  });
});
