// Tailscale hand-off/approval reachability: loopback stays the default, GRAFT_LISTEN_TAILNET=1
// selects the machine's tailnet IPv4 address for the listener, and the approvals Host allowlist
// follows the chosen bind. Pure helpers; no real Tailscale interface needed.
import assert from "node:assert/strict";
import test from "node:test";
import { approvalHostsFor } from "../dist/approvals.js";
import { defaultTailnetBind, tailnetListenEnabled } from "../dist/tailnet-bind.js";
import { resolveRemoteViewConfig } from "../dist/remote-view-config.js";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { tabHandoffCall } from "../dist/tab-handoff-core.js";

const interfaces = {
  tailscale0: [
    { address: "100.64.12.34", family: "IPv4", internal: false, netmask: "255.192.0.0" },
  ],
  eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false, netmask: "255.255.255.0" }],
};

test("tailnet default bind is opt-in and falls back to loopback when unset", () => {
  assert.equal(tailnetListenEnabled({}), false);
  assert.equal(defaultTailnetBind({}, interfaces), undefined);
  assert.equal(tailnetListenEnabled({ GRAFT_LISTEN_TAILNET: "1" }), true);
  assert.equal(defaultTailnetBind({ GRAFT_LISTEN_TAILNET: "1" }, interfaces), "100.64.12.34");
  assert.equal(
    defaultTailnetBind({ GRAFT_LISTEN_TAILNET: "true" }, { eth0: interfaces.eth0 }),
    undefined,
  );
});

test("approvals host allowlist follows loopback or a named tailnet bind", () => {
  const loopback = approvalHostsFor("127.0.0.1", 4781);
  assert.ok(loopback.has("127.0.0.1:4781"));
  assert.ok(loopback.has("localhost:4781"));
  const tailnet = approvalHostsFor("100.64.12.34", 4781);
  assert.deepEqual([...tailnet], ["100.64.12.34:4781"]);
});

test("unified auth hand-off uses a public tailnet base URL when configured", async () => {
  const hub = new TabHandoffHub({
    cdp: {
      bind: () => undefined,
      release: () => undefined,
      command: async () => ({}),
      fire: () => undefined,
      onEvent: () => () => undefined,
      connected: () => true,
    },
    resolveTarget: async (tabId) => ({
      target: {
        clientInstanceId: "dest-profile",
        browserRunId: "22222222-2222-4222-8222-222222222222",
        tabId,
        tabIncarnation: "33333333-3333-4333-8333-333333333333",
      },
      chatId: "chat-1",
      title: "X",
      url: "https://x.com/login",
    }),
    env: {},
  });
  hub.setUnifiedHandler({
    start: async () => ({
      site: "x.com",
      account: "@acct",
      destProfile: "dest-profile",
      destTabId: 7,
      destUrl: "https://x.com/login",
      message: "Choose",
      source: { available: false, detail: "no paired source" },
    }),
    state: async (requestId) => ({
      id: requestId,
      requestId,
      site: "x.com",
      account: "@acct",
      status: "awaiting",
      sourceAvailable: false,
      mismatch: false,
      message: "Choose",
    }),
    choose: async (requestId) => ({
      ok: false,
      state: {
        id: requestId,
        requestId,
        site: "x.com",
        account: "@acct",
        status: "awaiting",
        sourceAvailable: false,
        mismatch: false,
        message: "Choose",
      },
      error: "not used",
    }),
    stop: () => undefined,
  });
  try {
    const receipt = await tabHandoffCall(
      {
        tabHandoff: "start",
        kind: "auth",
        site: "x.com",
        account: "@acct",
        bind: "127.0.0.1",
        publicUrl: "https://box.tailnet.ts.net",
      },
      hub,
    );
    assert.match(receipt.url, /^https:\/\/box\.tailnet\.ts\.net\/handoff\/[A-Za-z0-9_-]+$/);
    assert.equal(receipt.publicUrl, "https://box.tailnet.ts.net");
    assert.equal(receipt.mode, "public-url");
    assert.deepEqual(receipt.choices, ["manual"]);
  } finally {
    await hub.closeAll();
  }
});

test("remote-view request links follow the tailnet or P2P bind like approvals and hand-off", () => {
  const loopback = resolveRemoteViewConfig({}, { interfaces });
  assert.equal(loopback.config.bind.listen, "127.0.0.1");
  const tailnet = resolveRemoteViewConfig({ GRAFT_LISTEN_TAILNET: "1" }, { interfaces });
  assert.equal(tailnet.config.bind.listen, "100.64.12.34");
  const p2p = resolveRemoteViewConfig(
    {},
    { interfaces: { eth0: interfaces.eth0 }, p2pBind: "192.168.1.20" },
  );
  assert.equal(p2p.config.bind.listen, "192.168.1.20");
  const explicit = resolveRemoteViewConfig(
    { GRAFT_LISTEN_TAILNET: "1", GRAFT_REMOTE_VIEW_BIND: "127.0.0.1" },
    { interfaces },
  );
  assert.equal(explicit.config.bind.listen, "127.0.0.1");
});
