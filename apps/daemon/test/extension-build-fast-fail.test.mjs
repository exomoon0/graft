// Extension/daemon build mismatch fast-fail: a known mismatch never waits for a cell deadline,
// and an old extension closing 4003 "Unsupported daemon response" fails the pending cell at once
// with the exact reload line. Headless WebSocket fixtures only; no Chrome.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserInventoryFullSchema } from "@graft/protocol";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { BrowserInventoryRegistry } from "../dist/browser-inventory-registry.js";
import { noteReportedExtensionBuild } from "../dist/extension-build.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-ext-mismatch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const buildFile = join(dir, "build-info.json");
  await writeFile(buildFile, JSON.stringify({ build: "installed-build" }));
  const previous = process.env.GRAFT_EXTENSION_BUILD_INFO;
  process.env.GRAFT_EXTENSION_BUILD_INFO = buildFile;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_EXTENSION_BUILD_INFO;
    else process.env.GRAFT_EXTENSION_BUILD_INFO = previous;
  });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const clientId = randomUUID();
  const runId = randomUUID();
  const extension = new WebSocket(`ws://127.0.0.1:${port}`);
  const [daemonSide] = await once(server, "connection");
  await once(extension, "open");
  const service = new BrowserControlService(dir);
  const inventory = new BrowserInventoryRegistry();
  service.useInventories(inventory);
  inventory.applyFull(
    BrowserInventoryFullSchema.parse({
      kind: "browser.inventory.full",
      clientInstanceId: clientId,
      browserRunId: runId,
      generation: 1,
      windows: [{ windowId: 1, focused: true, state: "normal", type: "normal" }],
      tabs: [],
    }),
  );
  service.connectExecutor(clientId, daemonSide, false, false, false, true);
  t.after(async () => {
    extension.close();
    daemonSide.close();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { service, extension, daemonSide, clientId };
}

function cell() {
  return {
    codeCell: {
      code: "return 1",
      timeoutMs: 60_000,
      onCall: async () => undefined,
      onProgress: () => undefined,
    },
  };
}

test("a known extension build mismatch fails a repl cell immediately with the reload line", async (t) => {
  const f = await fixture(t);
  const received = [];
  f.extension.on("message", (raw) => received.push(JSON.parse(String(raw))));
  noteReportedExtensionBuild(f.daemonSide, JSON.stringify({ build: "older-build" }));
  const started = Date.now();
  const output = JSON.parse(await f.service.execute(randomUUID(), "cell-1", cell()));
  const elapsed = Date.now() - started;
  assert.match(output.error, /Extension build mismatch — reload Graft in chrome:\/\/extensions/);
  assert.ok(elapsed < 1000, `fast fail took ${elapsed}ms`);
  assert.equal(
    received.some((message) => message.kind === "browser.code.run"),
    false,
    "no cell is sent to the mismatched extension",
  );
});

test("an old extension closing 4003 Unsupported daemon response fails the pending cell fast", async (t) => {
  const f = await fixture(t);
  const runReceived = new Promise((resolve) => {
    f.extension.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.kind === "browser.code.run") resolve(message);
    });
  });
  const pending = f.service.execute(randomUUID(), "cell-2", cell());
  const run = await runReceived;
  assert.equal(run.kind, "browser.code.run");
  const closedAt = Date.now();
  f.extension.close(4003, "Unsupported daemon response");
  const output = JSON.parse(await pending);
  const elapsed = Date.now() - closedAt;
  assert.match(output.error, /Extension build mismatch — reload Graft in chrome:\/\/extensions/);
  assert.ok(elapsed < 1000, `4003 close took ${elapsed}ms to fail`);
});
