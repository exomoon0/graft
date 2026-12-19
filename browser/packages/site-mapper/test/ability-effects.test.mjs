import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as files from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readAbility, runAbility, saveAbility } from "../dist/abilities.js";
import { siteCapabilities } from "../dist/site-capabilities.js";

async function withHome(run) {
  const root = await mkdtemp(join(tmpdir(), "ability-effects-"));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = root;
  const dir = join(root, "sites", "example.com");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "model.json"),
    JSON.stringify({
      site: "example.com",
      operations: [
        { id: "search", method: "GET", path: "/api/search", role: "read", params: [] },
        { id: "order", method: "POST", path: "/api/order", role: "action", params: [] },
        { id: "login", method: "POST", path: "/api/login", role: "auth", params: [] },
        { id: "markVisited", method: "POST", path: "/api/visited", role: "action", params: [] },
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
    name: "search",
    site: "example.com",
    kind: "read",
    inputs: { type: "object", properties: {} },
    ways: [{ kind: "api", operation: "search" }],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "agent",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("writes are listed with explicit and suspected kinds, per way", async () => {
  await withHome(async () => {
    const saved = await saveAbility(
      base({
        ways: [
          { kind: "api", operation: "search" },
          {
            kind: "steps",
            steps: [
              {
                kind: "click",
                target: { role: "button", name: "Delete item" },
                expectRequest: { method: "POST", path: "/api/delete" },
              },
              {
                kind: "click",
                target: { role: "button", name: "Sign out" },
                expectRequest: { method: "GET", path: "/logout" },
              },
              { kind: "read", target: { role: "link", name: "Item" } },
            ],
          },
          {
            kind: "script",
            runtime: "node",
            code: "return await siteMapper.write('order', inputs)",
          },
          { kind: "page", collect: { row: "body", fields: {} } },
        ],
      }),
    );
    assert.deepEqual(
      saved.ability.writes.map((write) => write.kind),
      ["explicit", "suspected", "explicit"],
    );
    assert.equal(saved.ability.writes[0].method, "POST");
    assert.equal(saved.ability.writes[0].path, "/api/delete");
    assert.equal(saved.ability.writes[1].method, "GET");
    assert.equal(saved.ability.writes[1].path, "/logout");
    assert.equal(saved.ability.writes[2].via, "script");
  });
});

test("a read that sends a non-GET is saved as a write; a suspected step stays a note", async () => {
  await withHome(async () => {
    const looked = await saveAbility(base());
    assert.equal(looked.ability.kind, "read");
    assert.equal(looked.ability.writes, undefined);

    const posted = await saveAbility(
      base({ name: "sign in", kind: "read", ways: [{ kind: "api", operation: "login" }] }),
    );
    assert.equal(posted.ability.kind, "write");
    assert.equal(posted.ability.writes[0].kind, "explicit");
    assert.equal(posted.ability.writes[0].method, "POST");

    // Replacing a stored read is classified, not refused: the caller still said "read".
    const stored = await saveAbility(base({ name: "find" }));
    assert.equal(stored.ability.kind, "read");
    const widened = await saveAbility(
      base({ name: "find", kind: "read", ways: [{ kind: "api", operation: "login" }] }),
    );
    assert.equal(widened.ability.kind, "write");

    // The caller changing a stored read's kind to write is still a contract break.
    await saveAbility(base({ name: "browse" }));
    await assert.rejects(
      saveAbility(
        base({ name: "browse", kind: "write", ways: [{ kind: "api", operation: "search" }] }),
      ),
      /read became a write/,
    );

    // A stats save keeps the kind it was given and does not inventory.
    const held = await saveAbility(
      base({ name: "sign in later", kind: "read", ways: [{ kind: "api", operation: "login" }] }),
      { check: false },
    );
    assert.equal(held.ability.kind, "read");
    assert.equal(held.ability.writes, undefined);

    // A sign-out flow is never saved as a read.
    await assert.rejects(
      saveAbility(
        base({
          name: "leave",
          kind: "read",
          ways: [
            {
              kind: "steps",
              steps: [
                {
                  kind: "click",
                  target: { role: "button", name: "Sign out" },
                  expectRequest: { method: "GET", path: "/logout" },
                },
              ],
            },
          ],
        }),
      ),
      /ABILITY_AUTH_FLOW/,
    );
  });
});

test("opening a page the site only marks visited stays a read", async () => {
  await withHome(async () => {
    // A site records the open with a POST to a visited/progress marker. With no answer or form
    // submitted that is still a read; asked as a write, the same request stays a write.
    const read = await saveAbility(
      base({ name: "browse items", ways: [{ kind: "api", operation: "markVisited" }] }),
    );
    assert.equal(read.ability.kind, "read", "a visit marker does not reclassify the read");
    assert.equal(read.ability.writes, undefined);

    const readStep = await saveAbility(
      base({
        name: "browse steps",
        ways: [
          {
            kind: "steps",
            steps: [
              {
                kind: "click",
                target: { role: "link", name: "Item" },
                expectRequest: { method: "POST", path: "/api/visited" },
              },
            ],
          },
        ],
      }),
    );
    assert.equal(readStep.ability.kind, "read");
    assert.equal(readStep.ability.writes, undefined);

    const write = await saveAbility(
      base({
        name: "record visit",
        kind: "write",
        ways: [{ kind: "api", operation: "markVisited" }],
      }),
    );
    assert.equal(write.ability.kind, "write", "an explicit write keeps its write kind");
    assert.ok(write.ability.writes?.[0]);
  });
});

test("a write ability's commit operation is explicit from the site model", async () => {
  await withHome(async () => {
    const saved = await saveAbility(
      base({
        name: "order tea",
        kind: "write",
        ways: [{ kind: "api", operation: "order", commit: 0 }],
      }),
    );
    assert.deepEqual(saved.ability.writes, [
      {
        id: "api:order:0",
        kind: "explicit",
        what: "order",
        via: "api",
        step: 0,
        method: "POST",
        path: "/api/order",
      },
    ]);
  });
});

test("the inventory never gates a run", async () => {
  await withHome(async () => {
    const saved = await saveAbility(base());
    const stored = await readAbility("example.com", saved.ability.name);
    stored.ways = [
      {
        kind: "steps",
        steps: [
          {
            kind: "click",
            target: { role: "button", name: "Delete item" },
            expectRequest: { method: "POST", path: "/api/delete" },
          },
        ],
      },
    ];
    const again = await saveAbility(stored);
    assert.equal(again.ability.writes[0].kind, "explicit");
    const acted = [];
    const host = {
      call: async () => assert.fail("the api was not asked"),
      controls: async () => [{ role: "button", name: "Delete item" }],
      act: async (step) => {
        acted.push(step);
        return { ok: true };
      },
    };
    const run = await runAbility("example.com", "search", {}, { via: "steps", host });
    assert.equal(run.via, "steps");
    assert.equal(acted.length, 1);
  });
});

test("capabilities show the writes, and a stats save keeps them", async () => {
  await withHome(async () => {
    const saved = await saveAbility(
      base({ name: "order tea", kind: "write", ways: [{ kind: "api", operation: "order" }] }),
    );
    const caps = await siteCapabilities("example.com");
    assert.deepEqual(caps.abilities[0].writes, saved.ability.writes);
    const again = await saveAbility(saved.ability, { check: false });
    assert.deepEqual(again.ability.writes, saved.ability.writes);
  });
});

test("the second committed effect is fenced before a process exit and a new client refuses replay", async () => {
  await withHome(async (home) => {
    const root = home ?? process.env.SITE_TO_API_HOME;
    const effects = join(root, "effects.txt");
    await saveAbility(
      base({
        name: "post-twice",
        kind: "write",
        inputs: {
          type: "object",
          properties: { label: { type: "string" }, count: { type: "number" } },
        },
        ways: [
          {
            kind: "api",
            commit: 1,
            operations: [{ operation: "first" }, { operation: "second" }, { operation: "third" }],
          },
        ],
      }),
      { check: false },
    );
    const moduleUrl = new URL("../dist/abilities.js", import.meta.url).href;
    const child = (crash) =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            "import { runAbility, abilityDirectory } from " + JSON.stringify(moduleUrl),
            'import { appendFileSync, readFileSync } from "node:fs";',
            'import { join } from "node:path";',
            "const crash = " + String(crash),
            'const path = join(process.env.SITE_TO_API_HOME, "effects.txt");',
            'const inputs = crash ? {label:"private-label",count:2} : {count:2,label:"private-label"};',
            'try { await runAbility("example.com", "post-twice", inputs, { host: { call: async (id) => {',
            '  const data = JSON.parse(readFileSync(join(abilityDirectory("example.com"),".write-keys.json"), "utf8"));',
            '  const entry = Object.values(data["post-twice"])[0];',
            '  if (entry.cursor?.id !== "way:0:api:" + (id === "first" ? 0 : 1) || entry.cursor.phase !== "entered")',
            '    throw new Error("effect did not have a durable before-send cursor");',
            '  appendFileSync(path, id + "\\n");',
            '  if (crash && id === "second") process.exit(17);',
            "  return { ok: true };",
            '} } }); } catch (error) { console.error(error.message); process.exit(error.outcome?.retry === "never" ? 19 : 1); }',
          ].join("\n"),
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
    const first = child(true);
    assert.equal(first.status, 17, first.stderr);
    // Restart must not age unresolved effects out of the normal completed-key TTL.
    const { abilityDirectory } = await import("../dist/abilities.js");
    const journalPath = join(abilityDirectory("example.com"), ".write-keys.json");
    const savedJournal = JSON.parse(await files.readFile(journalPath, "utf8"));
    Object.values(savedJournal["post-twice"])[0].at = "2000-01-01T00:00:00.000Z";
    await files.writeFile(journalPath, JSON.stringify(savedJournal));
    const next = child(false);
    assert.equal(next.status, 19, next.stderr);
    assert.match(
      next.stderr,
      /WRITE_UNCERTAIN.*step way:0:api:1, entered; 1 effect steps returned/,
    );
    assert.deepEqual((await files.readFile(effects, "utf8")).trim().split("\n"), [
      "first",
      "second",
    ]);
    const journal = await files.readFile(journalPath, "utf8");
    assert.doesNotMatch(journal, /private-label/);
  });
});

test("a later proven refusal cannot reopen earlier returned effect steps", async () => {
  await withHome(async () => {
    await saveAbility(
      base({
        name: "multi-submit",
        kind: "write",
        inputs: {},
        ways: [
          { kind: "api", operations: [{ operation: "first" }, { operation: "second" }] },
          { kind: "script", runtime: "node", code: "return 'must not fall through'" },
        ],
      }),
      { check: false },
    );
    const seen = [];
    const host = {
      call: async (id) => {
        seen.push(id);
        if (id === "second") throw new Error("HTTP 422 invalid size");
        return { ok: true };
      },
    };
    await assert.rejects(
      () => runAbility("example.com", "multi-submit", {}, { host }),
      (error) => error.outcome?.retry === "never" && error.outcome?.possible_commit === true,
    );
    await assert.rejects(
      () => runAbility("example.com", "multi-submit", {}, { host }),
      /WRITE_UNCERTAIN/,
    );
    assert.deepEqual(seen, ["first", "second"]);
  });
});
