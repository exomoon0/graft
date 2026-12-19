// F4/J31 regression: a relay opened for a waiting auth request carries the request's kind and
// expected account into its durable lease, so handing back while still on /login or the wrong
// account never releases the auth gate. Fake CDP; no Chrome.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { TabHandoffHub } from "../dist/tab-handoff.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
const wait = (ms = 0) => new Promise((done) => setTimeout(done, ms));

function fakeChannel() {
  const commands = [];
  return {
    commands,
    bind: () => undefined,
    release: () => undefined,
    command: async (_t, method) => {
      commands.push(method);
      return {};
    },
    fire: () => undefined,
    onEvent: () => () => undefined,
    connected: () => true,
  };
}

function viewerSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("error", reject);
    socket.on("open", () => resolve({ socket, messages }));
  });
}

async function nextMessage(messages, type, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find((m) => m.type === type);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received a ${type} message`);
}

async function waitForMessage(messages, predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await wait(10);
  }
  assert.fail(`viewer never received ${label}`);
}

test("F4/J31: an auth fallback relay lease binds the HumanRequest and refuses handback on /login or the wrong account", async () => {
  const base = fakeChannel();
  let pageUrl = "https://mail.example/login";
  let pageAccount = null;
  const channel = {
    ...base,
    command: async (t, method, params) => {
      base.commands.push([method, params]);
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "main", loaderId: "1", url: pageUrl } } };
      if (method === "Runtime.evaluate")
        return { result: { value: { url: pageUrl, hasLoginForm: false, account: pageAccount } } };
      return {};
    },
  };
  const dataDirectory = await mkdtemp(join(tmpdir(), "graft-relay-auth-lease-"));
  const hub = new TabHandoffHub({
    cdp: channel,
    dataDirectory,
    resolveTarget: async (tabId) => ({
      target: target(tabId),
      chatId: "chat-1",
      title: "Mail",
      url: pageUrl,
    }),
  });
  try {
    const requestId = "w4123456789abcdef0123";
    const handle = await hub.start({
      tabId: 7,
      request: { id: requestId, kind: "auth", expectedAccount: "@b" },
    });
    const key = `${CLIENT}/${RUN}/7/${INCARNATION}`;
    const { socket, messages } = await viewerSocket(handle.url.replace("http://", "ws://"));
    await nextMessage(messages, "state");
    const saved = JSON.parse(
      await readFile(join(dataDirectory, "remote-view-leases.json"), "utf8"),
    );
    assert.equal(saved.length, 1);
    assert.equal(saved[0].surface, "relay");
    assert.equal(saved[0].kind, "auth");
    assert.equal(saved[0].expectedAccount, "@b");
    assert.equal(saved[0].requestId, requestId);

    socket.send(JSON.stringify({ type: "handback" }));
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /Handback was not verified/.test(m.message),
      "login handback refusal",
    );
    assert.equal(hub.gate.isPaused(key), true, "a /login handback never releases the auth gate");

    messages.length = 0;
    pageUrl = "https://mail.example/inbox";
    pageAccount = "@other";
    socket.send(JSON.stringify({ type: "handback" }));
    await waitForMessage(
      messages,
      (m) => m.type === "error" && /Handback was not verified/.test(m.message),
      "wrong-account handback refusal",
    );
    assert.equal(hub.gate.isPaused(key), true, "a wrong account never releases the auth gate");

    messages.length = 0;
    pageAccount = "@b";
    socket.send(JSON.stringify({ type: "handback" }));
    for (let i = 0; i < 100 && hub.gate.state(key) !== "running"; i++) await wait(10);
    assert.equal(hub.gate.state(key), "running", "the expected account releases the lease");
    assert.equal(hub.list().length, 0);
  } finally {
    await hub.closeAll();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
