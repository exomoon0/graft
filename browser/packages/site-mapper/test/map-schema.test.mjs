import assert from "node:assert/strict";
import test from "node:test";
import { breakingChanges, schemaChanges } from "../dist/diff.js";
import { inferSchema } from "../dist/infer/schema.js";

const baseKeys = [
  "00",
  "1INCH",
  "AAVE",
  "ADA",
  "AUD",
  "BTC",
  "ETH",
  "EUR",
  "GBP",
  "JPY",
  "USD",
  "USDT",
];
const rates = (extra = [], drop = []) => ({
  data: {
    currency: "BTC",
    rates: Object.fromEntries(
      [...baseKeys.filter((key) => !drop.includes(key)), ...extra].map((key) => [key, "1.0"]),
    ),
  },
});

test("code-keyed dictionaries become maps and tolerate key churn", () => {
  const before = inferSchema([rates()]);
  const live = inferSchema([rates(["NMR"], ["00"])]);
  assert.equal(before.properties.data.properties.rates.additionalProperties.type, "string");
  assert.equal(before.properties.data.properties.rates.required, undefined);
  const changes = schemaChanges(before, live);
  assert.equal(breakingChanges(changes), false, changes.join("; "));
});

test("map value type changes still report breaking drift", () => {
  const before = inferSchema([rates()]);
  const changed = rates();
  changed.data.rates.USD = 1;
  const live = inferSchema([changed]);
  assert.equal(breakingChanges(schemaChanges(before, live)), true);
});

test("ordinary fixed records are not mistaken for maps", () => {
  const schema = inferSchema([
    { id: "a", title: "b", created_at: "2026-01-01", updated_at: "2026-01-02", score: 1 },
  ]);
  assert.ok(schema.properties.title);
  assert.deepEqual(schema.required, ["id", "title", "created_at", "updated_at", "score"]);
});
