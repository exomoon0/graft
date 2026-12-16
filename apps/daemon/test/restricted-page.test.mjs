// A restricted page (chrome://, another extension, Web Store) fails fast in the daemon with
// PROTECTED_UI before any executor dispatch; normal pages stay drivable.
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { drivableTab, restrictedTab, restrictedTabUrl } from "../dist/browser-control-values.js";

const CLIENT = "091b9308-1ee9-420e-b71f-a564a5a27701";
const RUN = "3ee7ba6e-5aad-4692-9e4e-fb4cff0964f8";
const CHAT = "968c135b-a48f-4f5e-9223-dff7f9a10a07";
const CHROME = { clientInstanceId: CLIENT, browserRunId: RUN, tabId: 3, tabIncarnation: RUN };
const WEB = { clientInstanceId: CLIENT, browserRunId: RUN, tabId: 4, tabIncarnation: RUN };

test("restricted pages are classified separately from ordinary non-drivable tabs", () => {
  assert.equal(restrictedTabUrl("chrome://settings"), true);
  assert.equal(restrictedTabUrl("chrome-extension://other/popup.html"), true);
  assert.equal(restrictedTabUrl("https://chromewebstore.google.com/detail/x"), true);
  assert.equal(restrictedTabUrl("https://example.test/"), false);
  assert.equal(restrictedTab({ url: "chrome://settings" }), true);
  assert.equal(drivableTab({ url: "chrome://settings" }), false);
  assert.equal(drivableTab({ url: "https://example.test/" }), true);
});

test("attachTab and navigate to a restricted page fail fast without sending to the executor", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const service = new BrowserControlService();
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  const ready = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const [socket] = await ready;
  await once(client, "open");
  const sent = [];
  socket.on("message", (data) => sent.push(JSON.parse(String(data))));
  inventory.applyFull(inventoryOf());
  service.connectExecutor(CLIENT, socket, true, true, true, true);
  try {
    const attach = JSON.parse(
      await service.execute(CHAT, "tool-attach", { steps: [{ op: "attachTab", target: CHROME }] }),
    );
    assert.equal(attach.steps[0].disposition, "failed");
    assert.equal(attach.steps[0].code, "PROTECTED_UI");
    assert.match(attach.steps[0].detail, /restricted page \(chrome:\/\/settings\)/);
    assert.equal(
      sent.filter((message) => message.kind === "browser.operation").length,
      0,
      "no executor dispatch for a restricted attach",
    );
    const navigate = JSON.parse(
      await service.execute(CHAT, "tool-navigate", {
        steps: [{ op: "navigate", target: WEB, url: "chrome://extensions" }],
      }),
    );
    assert.equal(navigate.steps[0].disposition, "failed");
    assert.equal(navigate.steps[0].code, "PROTECTED_UI");
    assert.match(navigate.steps[0].detail, /restricted page \(chrome:\/\/extensions\)/);
    assert.equal(
      sent.filter((message) => message.kind === "browser.operation").length,
      0,
      "no executor dispatch for a restricted navigation",
    );
  } finally {
    client.close();
    socket.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

function inventoryOf() {
  return BrowserInventoryFullSchema.parse({
    kind: "browser.inventory.full",
    clientInstanceId: CLIENT,
    browserRunId: RUN,
    generation: 1,
    windows: [{ windowId: 1, focused: true, state: "normal", type: "normal" }],
    tabs: [
      {
        target: CHROME,
        windowId: 1,
        index: 0,
        url: "chrome://settings",
        title: "Settings",
        status: "complete",
        active: false,
        pinned: false,
        groupId: -1,
        documentEpoch: 1,
      },
      {
        target: WEB,
        windowId: 1,
        index: 1,
        url: "https://shop.test/checkout",
        title: "Checkout",
        status: "complete",
        active: true,
        pinned: false,
        groupId: -1,
        documentEpoch: 1,
      },
    ],
  });
}
