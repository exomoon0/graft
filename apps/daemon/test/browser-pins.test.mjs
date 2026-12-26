import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { findBrowser, renamed, sitesOf, summarize } from "../dist/core-browsers.js";

// --browser pins: a pinned session runs in its own Chrome profile only.
const main = "091b9308-1ee9-420e-b71f-a564a5a27701";
const evalBrowser = "7c2f4b1e-0d5a-4e8b-9a61-3f2b8c9d0e14";
const pinned = "968c135b-a48f-4f5e-9223-dff7f9a10a07";
const loose = "005cfe90-b334-4b04-bb8e-e50b091f2fe5";

test("a pinned chat's tab opens only in its browser; other chats still open everywhere", async () => {
  const harness = await createHarness([main, evalBrowser]);
  try {
    harness.service.pinChat(pinned, evalBrowser);
    const seen = { [main]: [], [evalBrowser]: [] };
    for (const [id, client] of harness.clients)
      client.on("message", (data) => seen[id].push(JSON.parse(data.toString())));
    assert.equal(harness.service.openChatTab(pinned), 1);
    assert.equal(harness.service.openChatTab(loose), 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const opened = (id) =>
      seen[id].filter((m) => m.kind === "native.chat.open").map((m) => m.chatId);
    assert.deepEqual(opened(evalBrowser), [pinned, loose]);
    assert.deepEqual(opened(main), [loose]);

    const info = (chatId) =>
      harness.service
        .execute(chatId, "tool-info", { browserInfo: true })
        .then((text) => JSON.parse(text).clientInstanceIds.sort());
    assert.deepEqual(await info(pinned), [evalBrowser]);
    assert.deepEqual(await info(loose), [main, evalBrowser].sort());

    // A prompt typed in a profile's own chat claims the chat for it; --browser pins win.
    harness.service.claimChat(pinned, main);
    assert.deepEqual(await info(pinned), [evalBrowser]);
    harness.service.claimChat(loose, main);
    assert.deepEqual(await info(loose), [main]);
  } finally {
    await harness.close();
  }
});

test("with two browsers connected, a chat claimed for one browser runs only there", async () => {
  const harness = await createHarness([main, evalBrowser]);
  try {
    const boxChat = "4b6eb584-7124-496a-b715-7890da274a5e";
    assert.equal(harness.service.browserOf(boxChat), undefined, "ambiguous before binding");
    harness.service.claimChat(boxChat, evalBrowser);
    assert.equal(harness.service.browserOf(boxChat), evalBrowser);
    assert.equal(harness.service.browserForChat(boxChat), evalBrowser);
  } finally {
    await harness.close();
  }
});

test("a pinned chat cannot attach or drive a tab in another connected browser", async () => {
  const harness = await createHarness([main, evalBrowser]);
  try {
    harness.service.pinChat(pinned, main);
    const sent = [];
    for (const [id, client] of harness.clients)
      client.on("message", (data) => sent.push([id, JSON.parse(data.toString())]));
    const target = {
      clientInstanceId: evalBrowser,
      browserRunId: "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8",
      tabId: 19,
      tabIncarnation: "a1759117-6a6e-407e-b43d-e6100d9ffbd3",
    };
    const observed = JSON.parse(
      await harness.service.execute(pinned, "cross-observe", {
        steps: [{ op: "observe", target, kind: "semantic" }],
      }),
    );
    assert.equal(observed.steps[0].code, "BROWSER_OFFLINE");
    assert.match(observed.steps[0].detail, /only in its own browser/);
    const attached = JSON.parse(
      await harness.service.execute(pinned, "cross-attach", {
        steps: [{ op: "attachTab", target }],
      }),
    );
    assert.equal(attached.steps[0].code, "BROWSER_OFFLINE");
    assert.equal(
      sent.filter(([, message]) => message.kind === "browser.operation").length,
      0,
      "nothing was sent to the wrong browser",
    );
    const listed = JSON.parse(
      await harness.service.execute(pinned, "list-pinned", {
        steps: [{ op: "listTabs" }],
      }),
    );
    assert.equal(listed.steps[0].disposition, "completed");
    assert.ok(
      listed.steps[0].result.tabs.every((tab) => tab.target.clientInstanceId === main),
      "pinned listTabs only sees its pinned browser",
    );
  } finally {
    await harness.close();
  }
});

test("browsers are listed with their names and sites, and found by name or id prefix", async () => {
  const harness = await createHarness([main, evalBrowser]);
  try {
    const names = renamed({ [main]: "eval" }, evalBrowser, "eval");
    assert.deepEqual(names, { [evalBrowser]: "eval" }, "a name belongs to one browser");
    const list = summarize(harness.service, names);
    assert.equal(list.find((b) => b.clientInstanceId === evalBrowser).name, "eval");
    assert.deepEqual(list[0].sites, ["example.test"]);
    assert.equal(findBrowser(list, "eval").clientInstanceId, evalBrowser);
    assert.equal(findBrowser(list, "091b").clientInstanceId, main);
    assert.equal(findBrowser(list, "nope"), undefined);
    assert.deepEqual(renamed(names, evalBrowser, ""), {}, "an empty name clears it");
  } finally {
    await harness.close();
  }
});

test("sitesOf counts hosts, most tabs first, and skips non-web pages", () => {
  assert.deepEqual(
    sitesOf([
      "https://a.com/1",
      "chrome://newtab",
      "https://b.com",
      "https://a.com/2",
      "about:blank",
    ]),
    ["a.com", "b.com"],
  );
});

async function createHarness(ids) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  const clients = new Map();
  const sockets = [];
  for (const id of ids) {
    const ready = once(server, "connection");
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    const [socket] = await ready;
    await once(client, "open");
    inventory.applyFull(inventoryOf(id));
    service.connectExecutor(id, socket);
    clients.set(id, client);
    sockets.push(socket);
  }
  return {
    service,
    clients,
    inventory,
    close: async () => {
      for (const client of clients.values()) client.close();
      for (const socket of sockets) socket.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function inventoryOf(clientInstanceId) {
  const browserRunId = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
  return BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId,
    browserRunId,
    generation: 1,
    windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
    tabs: [
      {
        target: {
          clientInstanceId,
          browserRunId,
          tabId: 19,
          tabIncarnation: "a1759117-6a6e-407e-b43d-e6100d9ffbd3",
        },
        windowId: 4,
        index: 0,
        url: "https://example.test/synthetic",
        title: "Synthetic page",
        status: "complete",
        active: true,
        pinned: false,
        groupId: -1,
        documentEpoch: 4,
      },
    ],
  });
}

test("a chat's browser is its pin, else the only one connected, else unknown", () => {
  const service = new BrowserControlService();
  const executors = service["executors"];
  executors.set("one", {});
  assert.equal(service.browserOf("c1"), "one");
  executors.set("two", {});
  assert.equal(service.browserOf("c1"), undefined);
  service.pinChat("c1", "two");
  assert.equal(service.browserOf("c1"), "two");
});

test("a tab the browser reports lost leaves the tab list at once", async () => {
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  inventory.applyFull(inventoryOf(main));
  const target = inventory.get(main).tabs[0].target;
  service.executeTargetedStep = async () => ({ code: "TARGET_LOST" });
  const outcome = await service["executeStep"]("c1", "t1", "o1", { op: "evaluate", target }, 1000);
  assert.equal(outcome.code, "TARGET_LOST");
  assert.equal(inventory.get(main).tabs.length, 0, "graft tabs no longer lists the dead tab");
  assert.equal(inventory.evict(target), false, "evicting twice is harmless");
  inventory.applyFull({ ...inventoryOf(main), generation: 2 });
  assert.equal(inventory.get(main).tabs.length, 1, "a live tab comes back with the next snapshot");
});
