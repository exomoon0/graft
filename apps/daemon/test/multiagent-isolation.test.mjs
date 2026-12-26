import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { CROSS_SESSION_HINT } from "../dist/browser-control-values.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { DomainPacer, clampPace, hostOfUrl } from "../dist/domain-pacing.js";
import { pin } from "../dist/core-browsers.js";

const INSTANCE_1 = "091b9308-1ee9-420e-b71f-a564a5a27701";
const RUN_1 = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const INSTANCE_2 = "191b9308-1ee9-420e-b71f-a564a5a27702";
const RUN_2 = "4ee7ba6e-5aad-4692-9e4e-fb4cff0964f9";
const chatA = "968c135b-a48f-4f5e-9223-dff7f9a10a07";
const chatB = "005cfe90-b334-4b04-bb8e-e50b091f2fe5";
const target1 = {
  clientInstanceId: INSTANCE_1,
  browserRunId: RUN_1,
  tabId: 19,
  tabIncarnation: "a1759117-6a6e-407e-b43d-e6100d9ffbd3",
};
const borrowedTarget = {
  clientInstanceId: INSTANCE_1,
  browserRunId: RUN_1,
  tabId: 20,
  tabIncarnation: "b1759117-6a6e-407e-b43d-e6100d9ffbd3",
};

function tabOf(target, url = "https://example.test/synthetic") {
  return {
    target,
    windowId: 4,
    index: 0,
    url,
    title: "Synthetic page",
    status: "complete",
    active: true,
    pinned: false,
    groupId: -1,
    documentEpoch: 4,
  };
}

function inventoryOf(clientInstanceId, browserRunId, tabs, generation = 1) {
  return BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId,
    browserRunId,
    generation,
    windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
    tabs,
  });
}

async function executorPair(service, inventory, clientInstanceId) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const serverReady = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const [socket] = await serverReady;
  await once(client, "open");
  socket.on("message", (data) => service.handleExecutorResult(JSON.parse(data.toString()), socket));
  service.connectExecutor(clientInstanceId, socket);
  return {
    client,
    close: async () => {
      client.close();
      socket.close();
      await new Promise((done) => server.close(done));
    },
  };
}

async function createHarness() {
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  const first = await executorPair(service, inventory, INSTANCE_1, RUN_1);
  inventory.applyFull(inventoryOf(INSTANCE_1, RUN_1, [tabOf(target1), tabOf(borrowedTarget)]));
  return {
    service,
    inventory,
    pair1: first,
    close: async () => first.close(),
  };
}

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    socket.once("message", resolve);
    socket.once("error", reject);
  });
}

async function respondToOpenTab(harness, chatId, url, target) {
  const opening = harness.service.execute(chatId, `open-${url}`, {
    steps: [{ op: "openTab", clientInstanceId: target.clientInstanceId, url }],
  });
  const request = JSON.parse((await nextMessage(harness.pair1.client)).toString());
  harness.pair1.client.send(
    JSON.stringify({
      kind: "browser.operation.result",
      requestId: request.requestId,
      operationId: request.operationId,
      ok: true,
      result: { kind: "tab", tab: tabOf(target, url) },
    }),
  );
  return JSON.parse(await opening);
}

async function observeResponding(harness, chatId, target) {
  const pending = harness.service.execute(chatId, "observe", {
    steps: [{ op: "observe", target, kind: "semantic" }],
  });
  const request = JSON.parse((await nextMessage(harness.pair1.client)).toString());
  harness.pair1.client.send(
    JSON.stringify({
      kind: "browser.operation.result",
      requestId: request.requestId,
      operationId: request.operationId,
      ok: true,
      result: {
        kind: "semantic",
        source: "website",
        trust: "untrusted",
        target,
        documentEpoch: 4,
        snapshotId: "3d1d98ec-631c-4beb-b2f8-534b38ce34ce",
        url: "https://example.test/synthetic",
        nodes: [],
        truncated: false,
      },
    }),
  );
  return JSON.parse(await pending);
}

test("ambient steps into another session's tab are refused; explicit attach shares it", async () => {
  const harness = await createHarness();
  try {
    const opened = await respondToOpenTab(
      harness,
      chatA,
      "https://example.test/synthetic",
      target1,
    );
    assert.equal(opened.steps[0].disposition, "completed");

    // Ambient first step with no attach: refused crisply, never silently taken.
    const ambient = JSON.parse(
      await harness.service.execute(chatB, "observe", {
        steps: [{ op: "observe", target: target1, kind: "semantic" }],
      }),
    );
    assert.equal(ambient.steps[0].code, "CLAIM_CONFLICT");
    assert.equal(ambient.steps[0].detail, CROSS_SESSION_HINT);
    assert.match(ambient.steps[0].detail, /graft browsers launch <name>, then --browser <name>/);

    // Explicit attachTab is the opt-in share: same tab, and B's steps now run on it.
    const attached = JSON.parse(
      await harness.service.execute(chatB, "attach", {
        steps: [{ op: "attachTab", target: target1 }],
      }),
    );
    assert.equal(attached.steps[0].disposition, "completed");
    assert.equal(
      (await observeResponding(harness, chatB, target1)).steps[0].disposition,
      "completed",
    );

    // The owner still drives its own tab, and a user tab is still borrowable by anyone.
    assert.equal(
      (await observeResponding(harness, chatA, target1)).steps[0].disposition,
      "completed",
    );
    assert.equal(
      (await observeResponding(harness, chatB, borrowedTarget)).steps[0].disposition,
      "completed",
    );
  } finally {
    await harness.close();
  }
});

test("session exit releases ownership and pacing so the next worker is not blocked", async () => {
  const harness = await createHarness();
  try {
    await respondToOpenTab(harness, chatA, "https://example.test/synthetic", target1);
    await harness.service.execute(chatA, "close", { release: true, reset: true, tidy: true });
    const attached = JSON.parse(
      await harness.service.execute(chatB, "attach", {
        steps: [{ op: "attachTab", target: target1 }],
      }),
    );
    assert.equal(attached.steps[0].disposition, "completed");
  } finally {
    await harness.close();
  }
});

test("rapid open/close across a profile switch stays TARGET_LOST-safe and bounded", async () => {
  const harness = await createHarness();
  const pair2 = await executorPair(harness.service, harness.inventory, INSTANCE_2, RUN_2);
  try {
    harness.service.pinChat(chatA, INSTANCE_1);
    await respondToOpenTab(harness, chatA, "https://example.test/synthetic", target1);
    // The tab closes: the inventory drops it and the next step is a bounded TARGET_LOST.
    harness.inventory.applyFull(inventoryOf(INSTANCE_1, RUN_1, [tabOf(borrowedTarget)], 2));
    const lost = JSON.parse(
      await harness.service.execute(chatA, "observe-lost", {
        steps: [{ op: "observe", target: target1, kind: "semantic" }],
      }),
    );
    assert.equal(lost.steps[0].code, "TARGET_LOST");

    // Switch profile: the same rapid open/close on the second browser behaves the same way.
    harness.service.pinChat(chatA, INSTANCE_2);
    const target2 = { ...target1, clientInstanceId: INSTANCE_2, browserRunId: RUN_2, tabId: 31 };
    harness.inventory.applyFull(inventoryOf(INSTANCE_2, RUN_2, [tabOf(target2)], 1));
    const opening = harness.service.execute(chatA, "open-2", {
      steps: [{ op: "openTab", clientInstanceId: INSTANCE_2, url: "https://example.test/other" }],
    });
    const request = JSON.parse((await nextMessage(pair2.client)).toString());
    pair2.client.send(
      JSON.stringify({
        kind: "browser.operation.result",
        requestId: request.requestId,
        operationId: request.operationId,
        ok: true,
        result: { kind: "tab", tab: tabOf(target2, "https://example.test/other") },
      }),
    );
    assert.equal(JSON.parse(await opening).steps[0].disposition, "completed");
    const stolen = JSON.parse(
      await harness.service.execute(chatB, "observe-2", {
        steps: [{ op: "observe", target: target2, kind: "semantic" }],
      }),
    );
    assert.equal(stolen.steps[0].code, "CLAIM_CONFLICT");
    harness.inventory.applyFull(inventoryOf(INSTANCE_2, RUN_2, [], 2));
    const lostAgain = JSON.parse(
      await harness.service.execute(chatA, "observe-lost-2", {
        steps: [{ op: "observe", target: target2, kind: "semantic" }],
      }),
    );
    assert.equal(lostAgain.steps[0].code, "TARGET_LOST");
  } finally {
    await pair2.close();
    await harness.close();
  }
});

test("twenty concurrent sessions each open their own tab on one domain", async () => {
  const harness = await createHarness();
  const opened = [];
  harness.pair1.client.on("message", (raw) => {
    const request = JSON.parse(raw.toString());
    if (request.kind !== "browser.operation" || request.step.op !== "openTab") return;
    const n = opened.length;
    const target = {
      clientInstanceId: INSTANCE_1,
      browserRunId: RUN_1,
      tabId: 100 + n,
      tabIncarnation: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    };
    opened.push(target);
    harness.pair1.client.send(
      JSON.stringify({
        kind: "browser.operation.result",
        requestId: request.requestId,
        operationId: request.operationId,
        ok: true,
        result: { kind: "tab", tab: tabOf(target, request.step.url) },
      }),
    );
  });
  try {
    const chats = Array.from(
      { length: 20 },
      (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    const results = await Promise.all(
      chats.map((chatId, i) =>
        harness.service.execute(chatId, `open-${i}`, {
          steps: [
            { op: "openTab", clientInstanceId: INSTANCE_1, url: "https://example.test/same" },
          ],
        }),
      ),
    );
    for (const [i, raw] of results.entries()) {
      const parsed = JSON.parse(raw);
      assert.equal(parsed.steps[0].disposition, "completed", `chat ${i}`);
      assert.equal(parsed.steps[0].result.tab.target.tabId, opened[i].tabId);
    }
    assert.equal(new Set(opened.map((target) => target.tabId)).size, 20);
    // Each opened tab is its own session's: once inventoried, another chat's ambient
    // step into it is refused (its explicit attach is covered above).
    harness.inventory.applyFull(
      inventoryOf(
        INSTANCE_1,
        RUN_1,
        opened.map((target) => tabOf(target, "https://example.test/same")),
        2,
      ),
    );
    const stolen = JSON.parse(
      await harness.service.execute(chats[1], "steal", {
        steps: [{ op: "observe", target: opened[0], kind: "semantic" }],
      }),
    );
    assert.equal(stolen.steps[0].code, "CLAIM_CONFLICT");
    const own = JSON.parse(
      await harness.service.execute(chats[0], "own", {
        steps: [{ op: "attachTab", target: opened[0] }],
      }),
    );
    assert.equal(own.steps[0].disposition, "completed");
  } finally {
    await harness.close();
  }
});

test("session tidy release clears ownership and pacing without a realm reset", async () => {
  const harness = await createHarness();
  try {
    await respondToOpenTab(harness, chatA, "https://example.test/synthetic", target1);
    await harness.service.execute(chatA, "close", { release: true, tidy: true });
    const release = JSON.parse((await nextMessage(harness.pair1.client)).toString());
    assert.equal(release.kind, "browser.release");
    // The next worker may use the finished session's tab instead of being refused for 5 minutes.
    const borrowed = await observeResponding(harness, chatB, target1);
    assert.equal(borrowed.steps[0].disposition, "completed");
  } finally {
    await harness.close();
  }
});

test("attaching a chat's own opened tab never weakens its ownership for other chats", async () => {
  const harness = await createHarness();
  try {
    await respondToOpenTab(harness, chatA, "https://example.test/synthetic", target1);
    const attached = JSON.parse(
      await harness.service.execute(chatA, "attach-own", {
        steps: [{ op: "attachTab", target: target1 }],
      }),
    );
    assert.equal(attached.steps[0].disposition, "completed");
    const stolen = JSON.parse(
      await harness.service.execute(chatB, "observe-other", {
        steps: [{ op: "observe", target: target1, kind: "semantic" }],
      }),
    );
    assert.equal(stolen.steps[0].code, "CLAIM_CONFLICT");
  } finally {
    await harness.close();
  }
});

test("two chats sharing a tab take turns writing instead of colliding on CLAIM_CONFLICT", async () => {
  const harness = await createHarness();
  const seen = [];
  let firstRepliedAt = 0;
  try {
    await respondToOpenTab(harness, chatA, "https://example.test/synthetic", target1);
    const attached = JSON.parse(
      await harness.service.execute(chatB, "attach", {
        steps: [{ op: "attachTab", target: target1 }],
      }),
    );
    assert.equal(attached.steps[0].disposition, "completed");
    harness.pair1.client.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      if (request.kind !== "browser.operation" || request.step.op !== "click") return;
      seen.push({
        chatId: request.chatId,
        at: Date.now(),
        claimGeneration: request.claimGeneration,
      });
      const reply = () => {
        harness.pair1.client.send(
          JSON.stringify({
            kind: "browser.operation.result",
            requestId: request.requestId,
            operationId: request.operationId,
            ok: true,
            result: {
              kind: "action",
              target: target1,
              documentEpoch: 4,
              url: "https://example.test/synthetic",
              outcome: "changed",
              effect: "confirmed",
              evidence: "clicked",
            },
          }),
        );
      };
      const first = seen.length === 1;
      if (first) setTimeout(() => ((firstRepliedAt = Date.now()), reply()), 30);
      else reply();
    });
    const click = {
      op: "click",
      target: target1,
      element: { kind: "locator", role: "button", name: "Go" },
    };
    const [a, b] = await Promise.all([
      harness.service.execute(chatA, "write-a", { steps: [click] }),
      harness.service.execute(chatB, "write-b", { steps: [click] }),
    ]);
    assert.equal(JSON.parse(a).steps[0].disposition, "completed");
    assert.equal(JSON.parse(b).steps[0].disposition, "completed");
    assert.equal(seen.length, 2);
    assert.ok(seen[0].claimGeneration < seen[1].claimGeneration);
    assert.ok(seen[1].at >= firstRepliedAt, "the second write waited for the first");
  } finally {
    await harness.close();
  }
});

test("domain pacing spaces different sessions, never the same one, and is clamped", () => {
  let now = 1_000;
  const pacer = new DomainPacer(250, () => now);
  assert.equal(hostOfUrl("https://Example.test/a?b=1"), "example.test");
  assert.equal(hostOfUrl("not a url"), "");
  assert.equal(pacer.reserve("example.test", "a"), 0);
  now += 100;
  assert.equal(pacer.reserve("example.test", "a"), 0);
  const wait = pacer.reserve("example.test", "b");
  assert.ok(wait > 0 && wait <= 250, `wait ${wait}`);
  assert.equal(pacer.reserve("other.test", "b"), 0);
  pacer.forget("a");
  now += 1_000;
  assert.equal(pacer.reserve("example.test", "c"), 0);
  assert.equal(clampPace(-5), 0);
  assert.equal(clampPace(999_999), 10_000);
  assert.equal(pacer.setPaceMs(Number.NaN), 250);
  const off = new DomainPacer(0, () => now);
  assert.equal(off.reserve("example.test", "a"), 0);
  assert.equal(off.reserve("example.test", "b"), 0);
});

test("pinning a managed but stopped profile names the exact launch command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graft-pin-hint-"));
  try {
    await writeFile(
      join(dir, "profiles.json"),
      JSON.stringify({ profiles: { eval: { name: "eval" } } }),
    );
    const fakeBrowser = { connectedBrowsers: () => [], pinChat() {} };
    await assert.rejects(
      () => pin(fakeBrowser, dir, chatA, "eval"),
      /Start it first: graft browsers launch eval, then retry with --browser eval\.$/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
