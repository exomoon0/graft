import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import test from "node:test";
import WebSocket from "ws";
import { createRemoteViewRequestRoute } from "../dist/remote-view-preview-server.js";
import { RemoteViewStore } from "../dist/remote-view-store.js";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { secureHandoffRequest } from "../dist/tab-handoff-http.js";

const CLIENT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";
const target = (tabId) => ({
  clientInstanceId: CLIENT,
  browserRunId: RUN,
  tabId,
  tabIncarnation: INCARNATION,
});
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function fakeChannel() {
  const listeners = new Set();
  const commands = [];
  return {
    commands,
    listeners,
    emit(clientId, tabId, method, params, sessionId) {
      for (const listener of listeners) listener(clientId, tabId, method, params, sessionId);
    },
    bind: () => {},
    release: () => {},
    command: async (_t, method, params) => {
      commands.push([method, params]);
      return {};
    },
    fire: (_t, method, params) => commands.push([method, params]),
    onEvent: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    connected: () => true,
  };
}

const resolver = async (tabId) => ({
  target: target(tabId),
  chatId: "chat-1",
  title: "Tailnet Tab",
});

function pageRequest(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function viewerSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    const messages = [];
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("error", reject);
    socket.on("open", () => resolve({ socket, messages }));
  });
}

function cookieFrom(response) {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = /graft_handoff_viewer=([^;]+)/.exec(value ?? "");
  assert.ok(match, "viewer page sets the hand-off viewer cookie");
  return `graft_handoff_viewer=${match[1]}`;
}

test("remote-view request route allows bound Tailnet/private IP host without 421", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-rv-tailnet-"));
  try {
    const now = new Date("2026-12-28T10:00:00.000Z");
    const store = new RemoteViewStore(dir, () => now.getTime());
    const requestId = "req_tailnet_host_0001";
    await store.create(
      {
        id: requestId,
        state: "waiting",
        message: "Sign in",
        kind: "auth",
        since: now.toISOString(),
        tabId: 1,
        url: "https://example.com",
        clientInstanceId: CLIENT,
        host: "oracle",
      },
      requestId,
      now,
      300,
    );

    const route = createRemoteViewRequestRoute({
      directory: dir,
      env: {},
      now: () => now,
      hostName: "oracle",
    });
    route.setPort(43210, "100.64.0.42");

    const call = (method, path, headers, body) =>
      new Promise((resolve) => {
        const resHeaders = {};
        const chunks = [];
        const req = Object.assign(
          {
            method,
            url: path,
            headers,
            socket: { remoteAddress: "100.64.0.10" },
          },
          body !== undefined
            ? {
                async *[Symbol.asyncIterator]() {
                  yield Buffer.from(JSON.stringify(body));
                },
                destroy() {},
              }
            : {},
        );
        const res = {
          headersSent: false,
          statusCode: 200,
          setHeader(k, v) {
            resHeaders[k.toLowerCase()] = v;
          },
          writeHead(code, h) {
            this.statusCode = code;
            this.headersSent = true;
            if (h) for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v;
          },
          end(chunk) {
            if (chunk) chunks.push(Buffer.from(chunk));
            resolve({
              status: this.statusCode,
              headers: resHeaders,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          },
        };
        void route.handle(req, res);
      });

    const getRes = await call("GET", `/remote-view/requests/${requestId}/preview`, {
      host: "100.64.0.42:43210",
    });
    assert.equal(getRes.status, 200, getRes.body);

    const postRes = await call(
      "POST",
      `/remote-view/requests/${requestId}/exchange`,
      {
        host: "100.64.0.42:43210",
        origin: "http://100.64.0.42:43210",
        "content-type": "application/json",
      },
      { action: "dismiss" },
    );
    assert.equal(postRes.status, 200, postRes.body);

    const wrongHost = await call("GET", `/remote-view/requests/${requestId}/preview`, {
      host: "evil.example.test:43210",
    });
    assert.equal(wrongHost.status, 421);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secureHandoffRequest omits Secure flag for direct plain HTTP Tailnet IP access", () => {
  const direct = { headers: { host: "100.64.0.42:51234" } };
  assert.equal(secureHandoffRequest(direct, "https://graft.example.test/prefix"), false);

  const publicReq = { headers: { host: "graft.example.test" } };
  assert.equal(secureHandoffRequest(publicReq, "https://graft.example.test/prefix"), true);

  const forwarded = {
    headers: { host: "100.64.0.42:51234", "x-forwarded-proto": "https" },
  };
  assert.equal(secureHandoffRequest(forwarded, undefined), true);
});

test("handoff acks screencast frames while viewer is disconnected and replays lastFrame on reconnect", async () => {
  const channel = fakeChannel();
  const hub = new TabHandoffHub({ cdp: channel, resolveTarget: resolver });
  try {
    const handle = await hub.start({ tabId: 88, reconnectGraceSeconds: 60 });
    const page = await pageRequest(handle.url);
    assert.equal(page.status, 200);
    const cookie = cookieFrom(page);
    const wsUrl = handle.url.replace("http://", "ws://");

    const first = await viewerSocket(wsUrl, { headers: { cookie } });
    await wait(25);
    channel.emit(CLIENT, 88, "Page.screencastFrame", {
      data: "FRAME_ONE",
      sessionId: 101,
      metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 1 },
    });
    await wait(25);
    assert.ok(first.messages.some((m) => m.type === "frame" && m.data === "FRAME_ONE"));

    first.socket.close();
    await wait(40);

    // Frame arrives during disconnect blip: must still be acked so CDP does not stall.
    channel.emit(CLIENT, 88, "Page.screencastFrame", {
      data: "FRAME_TWO",
      sessionId: 102,
      metadata: { deviceWidth: 1280, deviceHeight: 720, timestamp: 2 },
    });
    await wait(15);
    assert.ok(
      channel.commands.some(
        ([method, params]) => method === "Page.screencastFrameAck" && params.sessionId === 102,
      ),
      "disconnected viewer blip must still ack screencast frames",
    );

    const second = await viewerSocket(wsUrl, { headers: { cookie } });
    await wait(25);
    assert.ok(
      second.messages.some((m) => m.type === "frame" && m.data === "FRAME_TWO"),
      "reconnected viewer receives lastFrame immediately",
    );
    second.socket.send(JSON.stringify({ type: "handback" }));
    await wait(40);
  } finally {
    await hub.closeAll();
  }
});
