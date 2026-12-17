import assert from "node:assert/strict";
import test from "node:test";
import { mappedRouteHealth } from "../dist/drift-guard.js";

test("a verified 410 on the recorded read is stale; other failures do not retire it", () => {
  const recorded = "https://example.test/api/items?limit=5";
  assert.equal(mappedRouteHealth(recorded, recorded, 410), "stale");
  assert.equal(mappedRouteHealth(recorded, "https://example.test/api/item", 410), undefined);
  for (const status of [401, 404, 429, 500, 503])
    assert.equal(mappedRouteHealth(recorded, recorded, status), undefined);
  assert.equal(mappedRouteHealth(recorded, undefined, 410), undefined);
});
test("a changed origin always requires review rather than being promoted as healthy", () => {
  assert.equal(
    mappedRouteHealth("https://example.test/api", "https://other.test/api", 200),
    "origin-changed",
  );
  assert.equal(mappedRouteHealth("not a URL", "https://other.test/api", 200), undefined);
});
