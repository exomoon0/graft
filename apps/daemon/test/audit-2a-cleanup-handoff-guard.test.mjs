import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteChangeSetsStore, openChatStore } from "@graft/store";
import { createTrigger } from "@graft/location";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { useChangeSets } from "../dist/host-requests.js";
import { createProductionRuntime } from "../dist/production-runtime.js";
import { RoutineScheduler } from "../dist/routine-scheduler.js";
import { createRoutineScopeChat, runExternalRoutine } from "../dist/routine-tool.js";
import { TriggerBridge } from "../dist/trigger-bridge.js";

async function tempFixture(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const data = join(root, "data");
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, data };
}

test("deleting a routine cleans up its routine:<id> change_sets via global wiring without touching other owners", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-cs-");
  const store = openChatStore(data);
  const changeSets = new SqliteChangeSetsStore(data);
  useChangeSets(changeSets);
  t.after(() => {
    useChangeSets(undefined);
    changeSets.close();
    store.close();
  });

  const options = (args) => ({
    store,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session: "cli",
    args,
  });

  const r1 = await runExternalRoutine(
    options({
      action: "create",
      title: "One",
      instruction: "Check one",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );
  const r2 = await runExternalRoutine(
    options({
      action: "create",
      title: "Two",
      instruction: "Check two",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );

  changeSets.put(`routine:${r1.routineId}`, "items", [["a", { price: 10 }]]);
  changeSets.put(`routine:${r2.routineId}`, "items", [["b", { price: 20 }]]);
  changeSets.put("chat:c1", "items", [["c", { price: 30 }]]);

  const result = await runExternalRoutine(options({ action: "delete", routineId: r1.routineId }));
  assert.deepEqual(result, { routineId: r1.routineId, deleted: true });
  assert.equal(changeSets.get(`routine:${r1.routineId}`, "items"), undefined);
  assert.deepEqual(changeSets.get(`routine:${r2.routineId}`, "items"), [["b", { price: 20 }]]);
  assert.deepEqual(changeSets.get("chat:c1", "items"), [["c", { price: 30 }]]);
});

test("change_sets cleanup obeys safe ordering (no wipe on delete failure) and swallows cleanup errors", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-cs-order-");
  const store = openChatStore(data);
  t.after(() => store.close());

  const makeOptions = (storeOverride, deleteChangeSetsOwner, args) => ({
    store: storeOverride,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session: "cli",
    deleteChangeSetsOwner,
    args,
  });

  const created = await runExternalRoutine(
    makeOptions(store, undefined, {
      action: "create",
      title: "Guarded",
      instruction: "Check guarded",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );

  // If store.deleteRoutine fails, deleteChangeSetsOwner must NOT be called.
  const callsBeforeFail = [];
  const failingStore = {
    ...store,
    getRoutine: (id, scope) => store.getRoutine(id, scope),
    listRoutines: (chatId, scope) => store.listRoutines(chatId, scope),
    deleteRoutine: () => {
      throw new Error("REVISION_CONFLICT");
    },
  };
  await assert.rejects(
    () =>
      runExternalRoutine(
        makeOptions(failingStore, (owner) => callsBeforeFail.push(owner), {
          action: "delete",
          routineId: created.routineId,
        }),
      ),
    /REVISION_CONFLICT/,
  );
  assert.deepEqual(callsBeforeFail, []);

  // If cleanup throws after store.deleteRoutine commits, delete still returns deleted: true.
  const cleanupAttempts = [];
  const deleted = await runExternalRoutine(
    makeOptions(
      store,
      (owner) => {
        cleanupAttempts.push(owner);
        throw new Error("DISK_FULL");
      },
      { action: "delete", routineId: created.routineId },
    ),
  );
  assert.deepEqual(deleted, { routineId: created.routineId, deleted: true });
  assert.deepEqual(cleanupAttempts, [`routine:${created.routineId}`]);
  assert.ok(store.getRoutine(created.routineId)?.deletedAt);
});

test("an in-flight routine check cannot re-insert change_sets after its routine is deleted", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-cs-race-");
  const store = openChatStore(data);
  const changeSets = new SqliteChangeSetsStore(data);
  useChangeSets(changeSets);
  t.after(() => {
    useChangeSets(undefined);
    changeSets.close();
    store.close();
  });

  const options = (args) => ({
    store,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session: "cli",
    args,
  });

  const created = await runExternalRoutine(
    options({
      action: "create",
      title: "Race",
      instruction: "Check race",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );

  let saveAnswer;
  const scheduler = new RoutineScheduler(store, {
    browserForChat: () => undefined,
    isInstanceAvailable: () => true,
    isHandoffPaused: () => false,
    pinChat: () => {},
    execute: async (_realm, _callId, input) => {
      // Simulate routine deletion completing while the check cell is running.
      await runExternalRoutine(options({ action: "delete", routineId: created.routineId }));
      saveAnswer = await input.codeCell.onCall({
        changeSets: "save",
        name: "items",
        entries: [["x", 1]],
      });
      return JSON.stringify({ value: false });
    },
    closeChatTabs: () => {},
  });

  await scheduler.start();
  try {
    const res = await runExternalRoutine({
      ...options({ action: "run", routineId: created.routineId, wait: true }),
      scheduler,
    });
    assert.equal(res.outcome, "unmet");
  } finally {
    scheduler.close();
  }
  assert.deepEqual(saveAnswer, { saved: false });
  assert.equal(changeSets.get(`routine:${created.routineId}`, "items"), undefined);
});

test("BrowserControlService.isHandoffPaused scopes pauses per browserId and for unpinned checks", () => {
  const service = new BrowserControlService();
  const gate = service.tabHandoffs().gate;
  assert.equal(service.isHandoffPaused(), false);
  assert.equal(service.isHandoffPaused("browser-a"), false);
  assert.equal(service.isHandoffPaused("browser-b"), false);

  gate.begin("browser-a/run1/10/1");
  assert.equal(service.isHandoffPaused(), true);
  assert.equal(service.isHandoffPaused("browser-a"), true);
  assert.equal(service.isHandoffPaused("browser-b"), false);

  gate.resume("browser-a/run1/10/1");
  assert.equal(service.isHandoffPaused(), false);
  assert.equal(service.isHandoffPaused("browser-a"), false);
});

async function createSchedulerTestRoutines(options) {
  const pausedRoutine = await runExternalRoutine(
    options({
      action: "create",
      title: "On A",
      instruction: "Check A",
      schedule: "every 15 minutes",
      check: "return true",
      browser: "browser-a",
      webhook: "https://example.com/hook",
    }),
  );
  const otherBrowserRoutine = await runExternalRoutine(
    options({
      action: "create",
      title: "On B",
      instruction: "Check B",
      schedule: "every 15 minutes",
      check: "return true",
      browser: "browser-b",
    }),
  );
  const unpinnedRoutine = await runExternalRoutine(
    options({
      action: "create",
      title: "Unpinned",
      instruction: "Check any",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );
  const shellRoutine = await runExternalRoutine(
    options({
      action: "create",
      title: "Shell check",
      instruction: "Check shell",
      schedule: "every 15 minutes",
      checkShell: "echo ok",
    }),
  );
  return { pausedRoutine, otherBrowserRoutine, unpinnedRoutine, shellRoutine };
}

test("RoutineScheduler skips browser checks during handoff pause, allows other browsers & shell checks, and resumes cleanly", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-sched-");
  const store = openChatStore(data);
  t.after(() => store.close());

  const pausedBrowsers = new Set(["browser-a"]);
  const executed = [];
  const alerts = [];
  const webhooks = [];

  const scheduler = new RoutineScheduler(store, {
    browserForChat: () => undefined,
    isInstanceAvailable: () => true,
    isHandoffPaused: (browserId) =>
      browserId ? pausedBrowsers.has(browserId) : pausedBrowsers.size > 0,
    pinChat: () => {},
    execute: async (realm) => {
      executed.push(realm);
      return JSON.stringify({ value: { ok: true } });
    },
    closeChatTabs: () => {},
  });
  scheduler.onAlert = (_chatId, title) => alerts.push(title);
  scheduler.webhookDeliver = async (routine) => {
    webhooks.push(routine.routineId);
    return {
      status: "delivered",
      statusCode: 200,
      attempts: 1,
      lastAttemptAt: new Date().toISOString(),
    };
  };

  const options = (args) => ({
    store,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    resolveBrowser: async (name) => name,
    session: "cli",
    scheduler,
    args,
  });

  const { pausedRoutine, otherBrowserRoutine, unpinnedRoutine, shellRoutine } =
    await createSchedulerTestRoutines(options);

  await scheduler.start();
  try {
    // Paused browser-a routine is skipped with HANDOFF_PAUSED; no execute, alert, or webhook.
    const rA = await runExternalRoutine(
      options({ action: "run", routineId: pausedRoutine.routineId, wait: true }),
    );
    assert.equal(rA.state, "skipped");
    assert.match(rA.error ?? "", /HANDOFF_PAUSED/);
    assert.equal(executed.length, 0);
    assert.equal(alerts.length, 0);
    assert.equal(webhooks.length, 0);

    // Unpinned browser routine is also skipped while any browser is paused.
    const rUnpinned = await runExternalRoutine(
      options({ action: "run", routineId: unpinnedRoutine.routineId, wait: true }),
    );
    assert.equal(rUnpinned.state, "skipped");
    assert.match(rUnpinned.error ?? "", /HANDOFF_PAUSED/);
    assert.equal(executed.length, 0);

    // Routine pinned to unpaused browser-b runs normally.
    const rB = await runExternalRoutine(
      options({ action: "run", routineId: otherBrowserRoutine.routineId, wait: true }),
    );
    assert.equal(rB.state, "completed");
    assert.equal(executed.length, 1);

    // Shell check never drives Chrome, so it is unaffected by a browser handoff pause.
    const rShell = await runExternalRoutine(
      options({ action: "run", routineId: shellRoutine.routineId, wait: true }),
    );
    assert.equal(rShell.state, "completed");

    // Once handoff resumes, browser-a routine runs normally.
    pausedBrowsers.clear();
    const rAResumed = await runExternalRoutine(
      options({ action: "run", routineId: pausedRoutine.routineId, wait: true }),
    );
    assert.equal(rAResumed.state, "completed");
    assert.equal(executed.length, 2);
  } finally {
    scheduler.close();
  }
});

test("RoutineScheduler records skipped (not failed) when holdCodeTargets races into HANDOFF_PAUSED", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-race-");
  const store = openChatStore(data);
  t.after(() => store.close());

  const scheduler = new RoutineScheduler(store, {
    browserForChat: () => undefined,
    isInstanceAvailable: () => true,
    isHandoffPaused: () => false,
    pinChat: () => {},
    execute: async () => JSON.stringify({ error: "HANDOFF_PAUSED", detail: "human has tab" }),
    closeChatTabs: () => {},
  });

  const options = (args) => ({
    store,
    createChat: async (title, origin) => createRoutineScopeChat(store, data, title, origin),
    getChat: (chatId) => store.getChat(chatId),
    session: "cli",
    scheduler,
    args,
  });

  const created = await runExternalRoutine(
    options({
      action: "create",
      title: "Race check",
      instruction: "Check race",
      schedule: "every 15 minutes",
      check: "return true",
    }),
  );

  await scheduler.start();
  try {
    const res = await runExternalRoutine(
      options({ action: "run", routineId: created.routineId, wait: true }),
    );
    assert.equal(res.state, "skipped");
    assert.match(store.getRoutineRun(res.runId)?.lastError ?? "", /HANDOFF_PAUSED/);
  } finally {
    scheduler.close();
  }
});

test("TriggerBridge suppresses triggers while handoff paused without polluting dedupe state", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-trigger-");
  const trigger = await createTrigger({ on: "url", match: "checkout", run: "return 'ok'" }, data);
  let paused = true;
  const runs = [];
  const bridge = new TriggerBridge({
    dataDirectory: data,
    broadcast: () => {},
    isHandoffPaused: () => paused,
    runCell: async (_t, code) => {
      runs.push(code);
      return "ok";
    },
    now: () => 1_000_000,
  });
  t.after(() => bridge.close());

  await bridge.start();
  const event = { kind: "url", url: "https://shop.test/checkout", tabId: 5 };

  const blocked = await bridge.receive(event);
  assert.equal(blocked.accepted, true);
  assert.equal(blocked.fired.length, 0);
  assert.deepEqual(blocked.suppressed, [trigger.id]);
  assert.equal(runs.length, 0);

  // Immediately after handoff resumes at the same timestamp, the event fires (not deduped).
  paused = false;
  const resumed = await bridge.receive(event);
  assert.equal(resumed.fired.length, 1);
  assert.equal(resumed.fired[0].outcome.ok, true);
  assert.deepEqual(runs, ["return 'ok'"]);
});

test("createProductionRuntime restores persisted handoff leases before routines and triggers start", async (t) => {
  const { data } = await tempFixture(t, "graft-audit-2a-restart-");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(data, { recursive: true });
  await writeFile(
    join(data, "remote-view-leases.json"),
    JSON.stringify(
      [
        {
          surface: "relay",
          requestId: "req-1",
          sessionId: "sess-1",
          targetKey: "browser-persisted/run-1/42/1",
          tabId: 42,
          clientInstanceId: "browser-persisted",
          title: "Login",
          url: "https://bank.example/login",
          acquiredAt: Date.now(),
          pausedKeys: ["browser-persisted/run-1/42/1"],
        },
      ],
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const runtime = createProductionRuntime(data);
  t.after(() => runtime.close());
  // Synchronous check right after createProductionRuntime (before awaiting ready):
  assert.equal(runtime.browserControl.isHandoffPaused("browser-persisted"), true);
  assert.equal(runtime.browserControl.isHandoffPaused("other-browser"), false);
  await runtime.ready;
  assert.equal(runtime.browserControl.isHandoffPaused("browser-persisted"), true);
});
