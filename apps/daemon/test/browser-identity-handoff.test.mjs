// Observed connected-browser identity (hostName, real profileName, clientInstanceId) in the
// browserInfo surface even with tabs=[], and browser.handoff()'s daemon route with fail-closed
// validation and a structured receipt. Headless: fake websocket, inventory, CDP channel only.
import assert from "node:assert/strict";
import { once } from "node:events";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { BrowserCodeCells } from "../dist/browser-code-cells.js";
import { observedBrowserIdentity } from "../dist/browser-identity.js";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { tabHandoffCall } from "../dist/tab-handoff-core.js";
import { handoffReceipt } from "../dist/tab-handoff-core.js";
import { createGraftHostHandler, useTabHandoffs } from "../dist/host-requests.js";

const MAIN = "091b9308-1ee9-420e-b71f-a564a5a27701";
const MANAGED = "7c2f4b1e-0d5a-4e8b-9a61-3f2b8c9d0e14";
const UNNAMED = "968c135b-a48f-4f5e-9223-dff7f9a10a07";
const RUN = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const INCARNATION = "a1759117-6a6e-407e-b43d-e6100d9ffbd3";
const CHAT = "4b6eb584-7124-496a-b715-7890da274a5e";

function emptyInventory(clientInstanceId) {
  return BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId,
    browserRunId: RUN,
    generation: 1,
    windows: [{ windowId: 4, focused: true, state: "normal", type: "normal" }],
    tabs: [],
  });
}

async function connectBrowsers(ids, directory) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const service = new BrowserControlService(directory);
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  const clients = [];
  for (const id of ids) {
    const ready = once(server, "connection");
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    const [socket] = await ready;
    await once(client, "open");
    inventory.applyFull(emptyInventory(id));
    service.connectExecutor(id, socket, false, false, false, true);
    clients.push({ client, socket });
  }
  return {
    service,
    close: async () => {
      for (const item of clients) {
        item.client.close();
        item.socket.close();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("browserInfo names real hostName, profileName and clientInstanceId with tabs=[]", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-browser-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ [MAIN]: "oracle" }));
  await writeFile(
    join(dir, "profiles.json"),
    JSON.stringify({
      profiles: { managed: { name: "managed", clientInstanceId: MANAGED } },
    }),
  );
  const previous = process.env.GRAFT_HOST_NAME;
  process.env.GRAFT_HOST_NAME = "dogfood-host";
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_HOST_NAME;
    else process.env.GRAFT_HOST_NAME = previous;
  });
  const harness = await connectBrowsers([MAIN, MANAGED, UNNAMED], dir);
  try {
    const info = JSON.parse(
      await harness.service.execute(CHAT, "tool-info", { browserInfo: true }),
    );
    assert.deepEqual([...info.clientInstanceIds].sort(), [MAIN, MANAGED, UNNAMED].sort());
    const byId = new Map(info.browsers.map((browser) => [browser.clientInstanceId, browser]));
    assert.deepEqual(byId.get(MAIN), {
      hostName: "dogfood-host",
      profileName: "oracle",
      clientInstanceId: MAIN,
      browserRunId: RUN,
    });
    assert.equal(byId.get(MANAGED).profileName, "managed");
    assert.equal(byId.get(MANAGED).hostName, "dogfood-host");
    assert.equal(byId.get(UNNAMED).profileName, null, "an unnamed profile is never invented");
    assert.equal(byId.get(UNNAMED).clientInstanceId, UNNAMED);

    harness.service.pinChat(CHAT, MAIN);
    const pinned = JSON.parse(
      await harness.service.execute(CHAT, "tool-info-2", { browserInfo: true }),
    );
    assert.deepEqual(pinned.clientInstanceIds, [MAIN]);
    assert.equal(pinned.browsers.length, 1);
    assert.equal(pinned.browsers[0].profileName, "oracle");
  } finally {
    await harness.close();
  }
});

test("observedBrowserIdentity reads names, managed profiles, and never invents one", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-browser-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "browser-names.json"), JSON.stringify({ [MAIN]: " named " }));
  await writeFile(
    join(dir, "profiles.json"),
    JSON.stringify({ profiles: { managed: { name: "managed", clientInstanceId: MANAGED } } }),
  );
  assert.deepEqual(await observedBrowserIdentity(dir, MAIN, "host"), {
    hostName: "host",
    profileName: "named",
    clientInstanceId: MAIN,
  });
  assert.equal((await observedBrowserIdentity(dir, MANAGED, "host")).profileName, "managed");
  assert.equal((await observedBrowserIdentity(dir, UNNAMED, "host")).profileName, null);
  assert.equal((await observedBrowserIdentity(undefined, UNNAMED, "host")).profileName, null);
});

test("a browser_code run carries the observed connection identity for the realm", async () => {
  const cells = new BrowserCodeCells(() => undefined);
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.sent = [];
  socket.send = (data) => socket.sent.push(JSON.parse(data));
  const run = cells.run(socket, MAIN, CHAT, "call-1", [], {
    code: "browser.identity.connection()",
    timeoutMs: 1000,
    connection: { hostName: "graft-host", profileName: "oracle" },
    onCall: async () => undefined,
    onProgress: () => undefined,
  });
  const frame = socket.sent[0];
  assert.deepEqual(frame.connection, { hostName: "graft-host", profileName: "oracle" });
  cells.handle(
    {
      kind: "browser.code.result",
      cellId: frame.cellId,
      output: "",
      steps: [],
      opened: [],
    },
    socket,
  );
  await run;
});

function fakeChannel() {
  const listeners = new Set();
  return {
    bind: () => undefined,
    release: () => undefined,
    command: async () => ({}),
    fire: () => undefined,
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
  };
}

const resolver = async (tabId) => ({
  target: {
    clientInstanceId: MAIN,
    browserRunId: RUN,
    tabId,
    tabIncarnation: INCARNATION,
  },
  chatId: CHAT,
  title: "Example tab",
});

test("tabHandoffCall starts with a structured receipt and validates fail-closed", async () => {
  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    const receipt = await tabHandoffCall({ tabHandoff: "start", tabId: 41 }, hub);
    assert.match(receipt.id, /^[0-9a-f]{8}$/);
    assert.match(receipt.url, /^http:\/\/127\.0\.0\.1:\d+\/handoff\/[A-Za-z0-9_-]+$/);
    assert.equal(receipt.link, receipt.url);
    assert.equal(receipt.ttlSeconds, 600);
    assert.equal(receipt.bind, "127.0.0.1");
    assert.equal(receipt.mode, "loopback");
    assert.equal(typeof receipt.expiresAt, "number");
    assert.deepEqual(receipt.tab, {
      tabId: 41,
      title: "Example tab",
      target: {
        clientInstanceId: MAIN,
        browserRunId: RUN,
        tabId: 41,
        tabIncarnation: INCARNATION,
      },
    });
    assert.equal((await tabHandoffCall({ tabHandoff: "list" }, hub)).length, 1);
    assert.deepEqual(await tabHandoffCall({ tabHandoff: "stop", id: receipt.id }, hub), {
      id: receipt.id,
      stopped: true,
    });
    assert.deepEqual(await tabHandoffCall({ tabHandoff: "list" }, hub), []);

    const publicReceipt = await tabHandoffCall(
      {
        tabHandoff: "start",
        tabId: 42,
        bind: "127.0.0.1",
        publicUrl: "https://graft.example.test/prefix/",
        ttlSeconds: 30,
        reconnectGraceSeconds: 5,
      },
      hub,
    );
    assert.match(publicReceipt.url, /^https:\/\/graft\.example\.test\/prefix\/handoff\//);
    assert.equal(publicReceipt.publicUrl, "https://graft.example.test/prefix");
    assert.equal(publicReceipt.ttlSeconds, 30);
    assert.equal(publicReceipt.reconnectGraceMs, 5000);
    assert.equal(publicReceipt.mode, "public-url");
    assert.equal(publicReceipt.bind, "127.0.0.1");

    const invalid = [
      [{ tabHandoff: "start" }, /needs a non-negative tab id/],
      [{ tabHandoff: "start", tabId: -1 }, /needs a non-negative tab id/],
      [{ tabHandoff: "start", tabId: "7" }, /needs a non-negative tab id/],
      [{ tabHandoff: "start", tabId: 43, bind: "0.0.0.0" }, /HANDOFF_BIND_REFUSED/],
      [{ tabHandoff: "start", tabId: 43, bind: "8.8.8.8" }, /HANDOFF_BIND_REFUSED/],
      [{ tabHandoff: "start", tabId: 43, bind: " " }, /INVALID_INPUT.*bind/],
      [{ tabHandoff: "start", tabId: 43, bind: "https://example.test" }, /HANDOFF_BIND_REFUSED/],
      [
        { tabHandoff: "start", tabId: 43, publicUrl: "http://public.example" },
        /HANDOFF_PUBLIC_URL_INVALID/,
      ],
      [
        { tabHandoff: "start", tabId: 43, publicUrl: "https://u:p@host.test" },
        /HANDOFF_PUBLIC_URL_INVALID/,
      ],
      [
        { tabHandoff: "start", tabId: 43, publicUrl: "https://host.test/?q=1" },
        /HANDOFF_PUBLIC_URL_INVALID/,
      ],
      [{ tabHandoff: "start", tabId: 43, publicUrl: "" }, /HANDOFF_PUBLIC_URL_INVALID/],
      [{ tabHandoff: "start", tabId: 43, ttlSeconds: 0 }, /ttlSeconds must be between/],
      [{ tabHandoff: "start", tabId: 43, ttlSeconds: 4 }, /ttlSeconds must be between/],
      [{ tabHandoff: "start", tabId: 43, ttlSeconds: 3601 }, /ttlSeconds must be between/],
      [{ tabHandoff: "start", tabId: 43, ttlSeconds: "60" }, /ttlSeconds must be a finite number/],
      [{ tabHandoff: "start", tabId: 43, reconnectGraceSeconds: -1 }, /reconnectGraceSeconds/],
      [{ tabHandoff: "start", tabId: 43, reconnectGraceSeconds: 3601 }, /reconnectGraceSeconds/],
      [{ tabHandoff: "start", tabId: 43, tunnel: true }, /does not accept option/],
      [{ tabHandoff: "stop" }, /needs an id/],
      [{ tabHandoff: "bogus" }, /UNSUPPORTED/],
    ];
    for (const [request, pattern] of invalid)
      await assert.rejects(tabHandoffCall(request, hub), pattern, JSON.stringify(request));
  } finally {
    await hub.closeAll();
  }
});

test("tabHandoffCall modes: private bind and tunnel receipts, and host-handler routing", async () => {
  const base = {
    id: "abcdef12",
    tabId: 7,
    title: "T",
    url: "https://graft.example.test/handoff/tok",
    expiresAt: 1000,
    ttlSeconds: 60,
    bind: "192.168.1.20",
    target: { clientInstanceId: MAIN, browserRunId: RUN, tabId: 7, tabIncarnation: INCARNATION },
  };
  assert.equal(handoffReceipt(base).mode, "private");
  assert.equal(handoffReceipt({ ...base, tunnel: "https://t.test" }).mode, "tunnel");

  const hub = new TabHandoffHub({ cdp: fakeChannel(), resolveTarget: resolver });
  try {
    useTabHandoffs((request) => tabHandoffCall(request, hub));
    const host = createGraftHostHandler({ source: "external", scope: CHAT });
    assert.deepEqual(await host({ tabHandoff: "list" }, { source: "external", scope: CHAT }), []);
    useTabHandoffs(undefined);
    await assert.rejects(
      host({ tabHandoff: "list" }, { source: "external", scope: CHAT }),
      /UNSUPPORTED: tab hand-offs run in the Graft daemon/,
    );
  } finally {
    useTabHandoffs(undefined);
    await hub.closeAll();
  }
});
