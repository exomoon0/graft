// File links ask the daemon (workspace.open) to open the file natively; failures surface as an
// alert in the chat page, never silently and never as a crash.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import test from "node:test";

async function load() {
  const directory = await mkdtemp(fileURLToPath(new URL("./.file-open-", import.meta.url)));
  const out = join(directory, "file-open-launch.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/file-open-launch.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: out,
    logLevel: "silent",
  });
  try {
    return await import(pathToFileURL(out).href);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
const launched = await load();

function fakeWindow() {
  const listeners = {};
  const alerts = [];
  return {
    listeners,
    alerts,
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    alert(message) {
      alerts.push(message);
    },
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("a file-open event sends workspace.open through the chat's client with the literal path", async () => {
  const sent = [];
  const client = {
    send(request) {
      sent.push(request);
      return 0;
    },
    async waitFor() {
      return {
        kind: "command.completed",
        requestId: sent[0].requestId,
        operation: "workspace.open",
        result: { kind: "workspace.opened", path: sent[0].payload.path },
      };
    },
  };
  const win = fakeWindow();
  globalThis.window = win;
  launched.installFileOpenLinks("chat-1", () => client);
  win.listeners["graft.open-file"](
    new globalThis.CustomEvent("graft.open-file", { detail: { path: "a b $(x).ts", line: 3 } }),
  );
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "command");
  assert.equal(sent[0].operation, "workspace.open");
  assert.deepEqual(sent[0].payload, { chatId: "chat-1", path: "a b $(x).ts" });
  assert.deepEqual(win.alerts, []);
});

test("diff excerpts in the event are accepted and ignored; the file itself opens", async () => {
  const sent = [];
  const client = {
    send(request) {
      sent.push(request);
      return 0;
    },
    async waitFor() {
      return {
        kind: "command.completed",
        requestId: sent[0].requestId,
        operation: "workspace.open",
        result: { kind: "workspace.opened", path: sent[0].payload.path },
      };
    },
  };
  const win = fakeWindow();
  globalThis.window = win;
  launched.installFileOpenLinks("chat-1", () => client);
  win.listeners["graft.open-file"](
    new globalThis.CustomEvent("graft.open-file", {
      detail: { path: "src/x.ts", original: "before", modified: "after" },
    }),
  );
  await settle();
  assert.deepEqual(sent[0].payload, { chatId: "chat-1", path: "src/x.ts" });
  assert.deepEqual(win.alerts, []);
});

test("a daemon failure and a missing connection both surface in the page, not silently", async () => {
  const win = fakeWindow();
  globalThis.window = win;
  const failing = {
    send: () => 0,
    async waitFor() {
      return {
        kind: "command.failed",
        requestId: randomUUID(),
        operation: "workspace.open",
        code: "INVALID_COMMAND",
        message: "No such file: missing.ts",
      };
    },
  };
  launched.installFileOpenLinks("chat-1", () => failing);
  win.listeners["graft.open-file"](
    new globalThis.CustomEvent("graft.open-file", { detail: { path: "missing.ts" } }),
  );
  await settle();
  assert.deepEqual(win.alerts, ["No such file: missing.ts"]);

  const down = fakeWindow();
  globalThis.window = down;
  launched.installFileOpenLinks("chat-1", () => undefined);
  down.listeners["graft.open-file"](
    new globalThis.CustomEvent("graft.open-file", { detail: { path: "x.ts" } }),
  );
  await settle();
  assert.match(down.alerts[0], /not connected/);
});

test("malformed events are ignored", async () => {
  const win = fakeWindow();
  globalThis.window = win;
  let sends = 0;
  launched.installFileOpenLinks("chat-1", () => ({
    send: () => (sends++, 0),
    waitFor: async () => ({}),
  }));
  win.listeners["graft.open-file"](
    new globalThis.CustomEvent("graft.open-file", { detail: { nope: 1 } }),
  );
  win.listeners["graft.open-file"]({ detail: { path: "x.ts" } });
  await settle();
  assert.equal(sends, 0);
  assert.deepEqual(win.alerts, []);
});
