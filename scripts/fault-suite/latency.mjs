/* eslint-disable max-lines-per-function -- one independent fault-suite scenario/helper per function */
// Synthetic network latency harness for interactive remote view. It runs the production viewer
// server/hub/screencast over a real loopback WebSocket, through a TCP proxy that adds 50 ms each
// way (100 ms RTT) and caps each direction at ~1.5 Mbps (3 Mbps aggregate). The CDP side is a
// deterministic fake that paints a 16 KiB JPEG-sized frame after each input; no real Chrome or
// real WAN is involved, which is reported honestly alongside the measured numbers.
import WebSocket from "ws";
import {
  PROFILE_A,
  TOKEN_A,
  establishSession,
  fakeChannel,
  fenced,
  makeConfig,
  makeTabs,
  startFixture,
  startNetworkProxy,
  waitFor,
} from "./helpers.mjs";

const FRAME_BYTES = 16 * 1024;
const ONE_WAY_MS = 50;
const BYTES_PER_SECOND = 187_500; // 1.5 Mbps each direction, 3 Mbps aggregate
const PAINT_MS = 5;
const SAMPLES = Number(process.env.GRAFT_FAULT_LATENCY_SAMPLES ?? 8);

function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function p50(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length / 2))] ?? 0;
}

function average(values) {
  return values.reduce((total, value) => total + value, 0) / Math.max(1, values.length);
}

function round(value) {
  return Math.round(value * 10) / 10;
}

export async function runLatencyHarness() {
  const proxy = await startNetworkProxy({ oneWayMs: ONE_WAY_MS, bytesPerSecond: BYTES_PER_SECOND });
  let frameCounter = 0;
  let seq = 0;
  let pendingFrameTimer;
  const emitFrame = (target) => {
    frameCounter += 1;
    const bytes = Buffer.alloc(FRAME_BYTES, frameCounter % 251).toString("base64");
    cdp.emit(
      PROFILE_A,
      target.tabId,
      "Page.screencastFrame",
      {
        data: bytes,
        metadata: { deviceWidth: 1280, deviceHeight: 720, deviceScaleFactor: 1 },
        sessionId: `screencast-${frameCounter}`,
      },
      `screencast-${frameCounter}`,
    );
  };
  const cdp = fakeChannel({
    onCommand: async (target, method) => {
      if (method === "Page.startScreencast") {
        clearTimeout(pendingFrameTimer);
        pendingFrameTimer = setTimeout(() => emitFrame(target), PAINT_MS);
      }
      return {};
    },
    onFire: (target, method) => {
      if (/^Input\./.test(method)) {
        clearTimeout(pendingFrameTimer);
        pendingFrameTimer = setTimeout(() => emitFrame(target), PAINT_MS);
      }
    },
  });
  const config = makeConfig({
    maxFps: 60,
    allowedHosts: [`127.0.0.1:${proxy.port}`],
  });
  const fixture = await startFixture({ cdp, config, tabs: makeTabs(), clockNow: () => Date.now() });
  proxy.setTarget(fixture.server.port);
  const firstFrameMs = [];
  const inputToVisibleMs = [];
  try {
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const session = await establishSession(fixture.server, TOKEN_A, { tabId: 11 });
      if (session.status !== 200) throw new Error(`session setup failed: ${session.status}`);
      const socket = new WebSocket(`ws://127.0.0.1:${proxy.port}/remote-view/ws`, {
        headers: { cookie: `graft_rv_session=${session.sessionCookie}` },
      });
      const messages = [];
      let lastSeq = 0;
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type === "frame" && typeof message.frameSeq === "number")
          lastSeq = Math.max(lastSeq, message.frameSeq);
        messages.push({ message, at: Date.now() });
      });
      await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const openedAt = Date.now();
      const first = await waitAt(
        messages,
        (entry) => entry.message.type === "frame",
        "first frame",
        5000,
      );
      firstFrameMs.push(first.at - openedAt);
      const stateEntry = await waitAt(
        messages,
        (entry) => entry.message.type === "state",
        "viewer state",
        3000,
      );
      const beforeSeq = lastSeq;
      const inputAt = Date.now();
      const body = fenced(stateEntry.message, ++seq, {
        type: "mouse",
        action: "move",
        fx: 0.5,
        fy: 0.5,
      });
      socket.send(body);
      const visible = await waitAt(
        messages,
        (entry) => entry.message.type === "frame" && entry.message.frameSeq > beforeSeq,
        "frame after input",
        5000,
      );
      inputToVisibleMs.push(visible.at - inputAt);
      socket.close();
      await waitFor(() => fixture.server.hub.listSessions().length === 0, "session cleanup");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return {
      setup:
        `${ONE_WAY_MS} ms one-way delay per direction (${ONE_WAY_MS * 2} ms RTT), ` +
        `${(BYTES_PER_SECOND * 8) / 1_000_000} Mbps each direction, ` +
        `${FRAME_BYTES} B base64 frame + ${PAINT_MS} ms fake paint; production viewer ` +
        "server/hub/screencast over loopback WS; fake CDP; no real browser or WAN.",
      samples: SAMPLES,
      firstFrameWarmMs: {
        samples: firstFrameMs.map(round),
        p50: round(p50(firstFrameMs)),
        p95: round(p95(firstFrameMs)),
        avg: round(average(firstFrameMs)),
        targetP95Ms: 2000,
        pass: p95(firstFrameMs) < 2000,
      },
      inputToVisibleMs: {
        samples: inputToVisibleMs.map(round),
        p50: round(p50(inputToVisibleMs)),
        p95: round(p95(inputToVisibleMs)),
        avg: round(average(inputToVisibleMs)),
        targetP95Ms: 350,
        pass: p95(inputToVisibleMs) < 350,
      },
    };
  } finally {
    clearTimeout(pendingFrameTimer);
    await fixture.close();
    await proxy.close();
  }
}

async function waitAt(entries, predicate, label, timeout) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const found = entries.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}
