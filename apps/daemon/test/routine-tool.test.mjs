import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { asChatId } from "@graft/domain";
import { createRoutineScopeChat, runExternalRoutine } from "../dist/routine-tool.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "graft-external-routine-"));
  const store = openChatStore(join(root, "data"));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const options = (session, args) => ({
    store,
    createChat: async (title, origin) =>
      createRoutineScopeChat(store, join(root, "data"), title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session,
    args,
  });
  return { store, options, root };
}

test("an outside agent creates, lists, pauses and deletes only its own routines", async (t) => {
  const { options, store } = await fixture(t);
  const created = await runExternalRoutine(
    options("mcp", {
      action: "create",
      title: "Watch lamps",
      instruction: "Check the lamp listings and tell me about new ones.",
      schedule: "every 15 minutes",
      check: "return true",
      sites: ["shop.example"],
    }),
  );
  assert.ok(created.routineId);
  assert.equal(created.title, "Watch lamps");
  assert.equal(created.enabled, true);
  assert.deepEqual(created.sites, ["shop.example"]);
  assert.equal(created.check, true);
  assert.equal(
    store.getChat(created.chatId)?.origin,
    "mcp",
    "a new chat carries the caller's origin",
  );

  const mcpList = await runExternalRoutine(options("mcp", { action: "list" }));
  assert.deepEqual(
    mcpList.map((routine) => routine.routineId),
    [created.routineId],
  );
  assert.deepEqual(await runExternalRoutine(options("cli", { action: "list" })), []);

  await assert.rejects(
    () => runExternalRoutine(options("cli", { action: "pause", routineId: created.routineId })),
    /No routine/,
  );
  const paused = await runExternalRoutine(
    options("mcp", { action: "pause", routineId: created.routineId }),
  );
  assert.equal(paused.enabled, false);
  const resumed = await runExternalRoutine(
    options("mcp", { action: "resume", routineId: created.routineId }),
  );
  assert.equal(resumed.enabled, true);
  assert.ok(resumed.nextDueAt, "resume schedules the next run");

  await assert.rejects(
    () => runExternalRoutine(options("cli", { action: "delete", routineId: created.routineId })),
    /No routine/,
  );
  assert.deepEqual(
    await runExternalRoutine(options("mcp", { action: "delete", routineId: created.routineId })),
    { routineId: created.routineId, deleted: true },
  );
  assert.equal(store.getRoutine(created.routineId)?.deletedAt !== null, true);
});

test("a pinned webhook routine keeps its secret out of the reply, and a user routine stays the user's", async (t) => {
  const { options, store, root } = await fixture(t);
  const pinned = await runExternalRoutine({
    ...options("cli", {
      action: "create",
      title: "Submit the form",
      instruction: "Submit it.",
      schedule: "every 15 minutes",
      check: "return { ok: true }",
      webhook: "https://example.com/hooks/graft",
      webhookSecret: "top-secret",
      webhookOnly: true,
      browser: "Work",
    }),
    resolveBrowser: async (name, chatId) => {
      assert.equal(name, "Work");
      assert.ok(chatId);
      return "22222222-2222-4222-8222-222222222222";
    },
  });
  assert.equal(pinned.webhook, "https://example.com/hooks/graft");
  assert.equal(pinned.webhookOnly, true);
  assert.equal(pinned.effect, "irreversible");
  assert.equal(pinned.requiredBrowserInstanceId, "22222222-2222-4222-8222-222222222222");
  assert.equal(JSON.stringify(pinned).includes("top-secret"), false);
  const stored = store.getRoutine(pinned.routineId);
  assert.equal(stored.webhook.secret, "top-secret");
  assert.equal(stored.webhookOnly, true);

  // A routine in a scope the user made is the user's: an outside agent cannot manage it.
  const userChat = store.createDraft({
    chatId: asChatId(randomUUID()),
    title: "User chat",
    projectId: null,
    origin: "user",
    pinned: false,
    archived: false,
    workingDirectory: join(root, "data"),
    status: "draft",
    activationId: null,
    piReference: null,
    piMaterialized: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const now = new Date();
  const userRoutine = store.createRoutine({
    routineId: randomUUID(),
    chatId: userChat.chatId,
    title: "User routine",
    instruction: "Check something.",
    check: null,
    sites: [],
    schedule: { kind: "interval", everyMinutes: 15, anchorUtc: now.toISOString(), timeZone: "UTC" },
    nextDueAt: new Date(now.getTime() + 900_000).toISOString(),
    requiredBrowserInstanceId: null,
    enabled: true,
    deletedAt: null,
    revision: 1,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  await assert.rejects(
    () => runExternalRoutine(options("mcp", { action: "pause", routineId: userRoutine.routineId })),
    /No routine/,
  );
});

test("a read-only watch defaults to read, shows its last run, runs on demand and surfaces failures", async (t) => {
  const { options, store } = await fixture(t);
  const watch = await runExternalRoutine(
    options("cli", {
      action: "create",
      title: "Top posts",
      instruction: "Tell me about new top posts.",
      schedule: "every 15 minutes",
      check: "return await site.run('subreddit-top-week', {})",
      sites: ["reddit.com"],
    }),
  );
  assert.equal(watch.effect, "read", "a watcher is a read unless marked write");
  await assert.rejects(
    runExternalRoutine(
      options("cli", { action: "create", instruction: "Post my daily update.", schedule: "daily" }),
    ),
    /needs an executable check/,
    "a watcher with no executable check is rejected at creation",
  );
  const marked = await runExternalRoutine(
    options("cli", {
      action: "create",
      instruction: "Watch it.",
      schedule: "daily",
      check: "return true",
      effect: "write",
    }),
  );
  assert.equal(marked.effect, "write");

  const queued = await runExternalRoutine(
    options("cli", { action: "run", routineId: watch.routineId }),
  );
  assert.equal(queued.routineId, watch.routineId);
  assert.equal(store.getRoutineRun(queued.runId).state, "due", "the scheduler picks it up");

  store.updateRoutineRun(
    queued.runId,
    {
      state: "failed",
      lastError: "CHECK_FAILED: SITE_UNKNOWN",
      completedAt: new Date().toISOString(),
    },
    new Date().toISOString(),
  );
  const listed = await runExternalRoutine(options("cli", { action: "list" }));
  const row = listed.find((routine) => routine.routineId === watch.routineId);
  assert.equal(row.lastRun.state, "failed");
  assert.match(row.lastRun.error, /SITE_UNKNOWN/);
  const failing = await runExternalRoutine(options("cli", { action: "failing" }));
  assert.deepEqual(await runExternalRoutine(options("mcp", { action: "failing" })), []);
  assert.deepEqual(
    failing.map((routine) => routine.routineId),
    [watch.routineId],
  );
  await assert.rejects(
    runExternalRoutine(options("cli", { action: "run", routineId: "nope" })),
    /No routine nope/,
  );
});

test("authenticated watcher ownership is enforced at every lookup, including exact ids and profiles", async (t) => {
  const { options, store } = await fixture(t);
  const alice = { principal: "mcp:http:client:alice", browserId: "profile-a" };
  const bob = { principal: "mcp:http:client:bob", browserId: "profile-b" };
  const execute = (owner, args) => runExternalRoutine({ ...options("mcp", args), owner });
  const created = await execute(alice, {
    action: "create",
    title: "Same name",
    instruction: "Check availability",
    check: "return true",
    schedule: "daily",
  });
  const other = await execute(bob, {
    action: "create",
    title: "Same name",
    instruction: "Check availability",
    check: "return false",
    schedule: "daily",
  });
  assert.equal(store.getRoutine(created.routineId, bob), undefined);
  assert.equal(
    store.getRoutine(created.routineId, { ...alice, browserId: "profile-b" }),
    undefined,
  );
  assert.deepEqual(
    (await execute(bob, { action: "list" })).map((r) => r.routineId),
    [other.routineId],
  );
  assert.equal(
    (await execute(alice, { action: "get", routineId: created.routineId })).routineId,
    created.routineId,
  );
  for (const action of ["get", "run", "pause", "resume", "delete"]) {
    await assert.rejects(
      () => execute(bob, { action, routineId: created.routineId, owner: alice.principal }),
      /No routine/,
    );
    await assert.rejects(
      () => execute({ ...alice, browserId: "profile-b" }, { action, routineId: created.routineId }),
      /No routine/,
    );
  }
  const byName = await execute(bob, { action: "history", name: "Same name" });
  assert.equal(byName.watcher.routineId, other.routineId, "a foreign duplicate title is invisible");
  await assert.rejects(
    () => execute(bob, { action: "history", name: created.routineId }),
    /No watcher/,
  );
  const run = await execute(alice, { action: "run", routineId: created.routineId });
  store.updateRoutineRun(
    run.runId,
    { state: "failed", lastError: "Authorization: Bearer abcdefghijklmnop1234" },
    new Date().toISOString(),
  );
  assert.deepEqual(await execute(bob, { action: "failing" }), []);
  const [failed] = await execute(alice, { action: "failing" });
  assert.equal(failed.routineId, created.routineId);
  assert.doesNotMatch(failed.lastRun.error, /abcdefghijklmnop1234/);
  await assert.rejects(
    () =>
      execute(bob, {
        action: "create",
        chatId: created.chatId,
        title: "Hijacked origin",
        instruction: "Run",
        check: "return true",
        schedule: "daily",
      }),
    /No chat/,
  );
  await execute(alice, { action: "delete", routineId: created.routineId });
  const historical = await execute(alice, { action: "history", name: created.routineId });
  assert.equal(historical.watcher.deleted, true);
  await assert.rejects(
    () => execute(bob, { action: "history", name: created.routineId }),
    /No watcher/,
  );
});

test(
  "manual wait wakes the scheduler and returns the recorded check for its run",
  { timeout: 3000 },
  async (t) => {
    const { RoutineScheduler } = await import("../dist/routine-scheduler.js");
    const { store, options } = await fixture(t);
    const value = { fired: false, summary: "unknown" };
    const scheduler = new RoutineScheduler(store, {
      browserForChat: () => undefined,
      execute: async () => JSON.stringify({ value }),
      closeChatTabs: () => {},
    });
    const created = await runExternalRoutine(
      options("cli", {
        action: "create",
        instruction: "Check lamp",
        schedule: "every 15 minutes",
        check: "const r = await browser.fetch(url); return r.body",
      }),
    );
    assert.match(created.warning, /\.text/);
    const routineId = created.routineId;
    scheduler.onCheck = (routine, check) =>
      store.watcherHistory.recordCheck(routine.routineId, check);
    await scheduler.start();
    try {
      const result = await runExternalRoutine({
        ...options("cli", { action: "run", routineId, wait: true }),
        scheduler,
      });
      assert.equal(result.outcome, "unmet");
      assert.deepEqual(result.value, value);
      assert.equal(store.getRoutineRun(result.runId).state, "skipped");
      const history = await runExternalRoutine(
        options("cli", { action: "history", name: routineId }),
      );
      assert.equal(history.entries[0].outcome, "unmet");
    } finally {
      scheduler.close();
    }
  },
);
