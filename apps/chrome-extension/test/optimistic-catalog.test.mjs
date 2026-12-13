import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import test from "node:test";

async function loadController(name) {
  const directory = await mkdtemp(join(tmpdir(), "graft-optimistic-"));
  const outfile = join(directory, `${name}.mjs`);
  await build({
    entryPoints: [fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  return { module: await import(pathToFileURL(outfile).href), directory };
}

const chat = {
  chatId: "11111111-1111-4111-8111-111111111111",
  title: "Notes",
  projectId: null,
  origin: "user",
  pinned: false,
  archived: false,
  status: "ready",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function fakeClient(outcome) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return {
    release: () => release(),
    send: () => 0,
    waitFor: async () => {
      await gate;
      if (outcome === "failed") return { kind: "command.failed", requestId: "x", message: "nope" };
      return { kind: "command.completed", requestId: "x", result: { kind: "chat.updated" } };
    },
  };
}

test("home catalog pin shows before the RPC answers and rolls back on failure", async () => {
  const { module, directory } = await loadController("home-catalog-controller");
  try {
    for (const outcome of ["completed", "failed"]) {
      const client = fakeClient(outcome);
      const errors = [];
      let changes = 0;
      const controller = new module.HomeCatalogController({
        client: () => client,
        onError: (message) => errors.push(message),
        onClearError: () => undefined,
        onChange: () => {
          changes += 1;
        },
        refreshHome: async () => undefined,
      });
      controller.results = [{ ...chat }];
      const done = controller.togglePinned(controller.results[0]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        controller.results[0].pinned,
        true,
        `${outcome}: pin is visible while the RPC is in flight`,
      );
      assert.ok(changes >= 1);
      client.release();
      await done;
      if (outcome === "completed") {
        assert.equal(controller.results[0].pinned, true);
        assert.deepEqual(errors, []);
      } else {
        assert.equal(controller.results[0].pinned, false, "failure restores the previous list");
        assert.deepEqual(errors, ["nope"]);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sidebar pin is optimistic; a failed pin restores the previous row", async () => {
  const { module, directory } = await loadController("chat-sidebar-controller");
  try {
    const client = fakeClient("failed");
    const errors = [];
    const controller = new module.ChatSidebarController({
      currentChatId: "other",
      client: () => client,
      openChat: async () => undefined,
      onChange: () => undefined,
      onError: (message) => errors.push(message),
    });
    controller.chats = [{ ...chat }];
    const done = controller.changeChat(controller.chats[0], "pin");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.chats[0].pinned, true, "pin shows before the RPC answers");
    client.release();
    await done;
    assert.equal(controller.chats[0].pinned, false);
    assert.deepEqual(errors, ["nope"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
