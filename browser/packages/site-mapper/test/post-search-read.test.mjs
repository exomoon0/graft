// A search that runs as a POST (the operation is classified as a read when the site was
// mapped) is still a read: saving it must not reclassify the ability as a write just for
// the HTTP method, or every non-action remix refuses it. A genuine POST action stays a write.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveAbility } from "../dist/abilities.js";
import { runRemix, saveRemix } from "../dist/remixes.js";

async function withHome(run) {
  const root = await mkdtemp(join(tmpdir(), "post-search-read-"));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  const dir = join(root, "sites", "example.com");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "model.json"),
    JSON.stringify({
      site: "example.com",
      operations: [
        {
          id: "itemDevQuery",
          method: "POST",
          path: "/1/indexes/Item_dev/query",
          role: "read",
          params: [],
        },
        { id: "order", method: "POST", path: "/api/order", role: "action", params: [] },
        { id: "login", method: "POST", path: "/api/login", role: "auth", params: [] },
      ],
    }),
  );
  try {
    return await run(root);
  } finally {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function base(overrides = {}) {
  const now = new Date().toISOString();
  return {
    name: "search_stories",
    site: "example.com",
    kind: "read",
    inputs: { type: "object", properties: { q: { type: "string" } } },
    ways: [{ kind: "api", operation: "itemDevQuery", params: { q: "{{inputs.q}}" } }],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "agent",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("a POST search classified as a read stays a read and runs in a non-action remix", () =>
  withHome(async () => {
    const saved = await saveAbility(base());
    assert.equal(saved.ability.kind, "read", "the search POST does not reclassify the ability");
    assert.equal(saved.ability.writes, undefined, "no write is inventoried for a read POST");

    await saveRemix({
      name: "stories",
      pattern: "aggregate",
      parts: [{ site: "example.com", ability: "search_stories", label: "Stories" }],
    });
    const run = await runRemix("stories", async () => ({ result: [{ title: "tea" }] }));
    assert.deepEqual(run.view, [{ source: "Stories", title: "tea" }]);
  }));

test("genuine POST actions and auth stay writes", () =>
  withHome(async () => {
    for (const [name, operation] of [
      ["order tea", "order"],
      ["sign in", "login"],
    ]) {
      const saved = await saveAbility(
        base({
          name,
          kind: "read",
          inputs: { type: "object", properties: {} },
          ways: [{ kind: "api", operation }],
        }),
      );
      assert.equal(saved.ability.kind, "write", `${operation} is still a write`);
      assert.equal(saved.ability.writes?.[0]?.kind, "explicit");
    }
  }));
