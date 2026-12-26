// Core requests added for P0.3/P0.4/P1.3: unified approvals actions, daemon-owned patches and
// triggers, selected-daemon mapped sites, and observed site-account contracts. No Chrome.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { installAttention } from "../dist/attention-runtime.js";
import { registerCarryoverProposal } from "../dist/carryover-grants.js";
import {
  handleCoreApprovals,
  handleCorePatches,
  handleCoreSites,
  handleCoreTriggers,
} from "../dist/core-targets.js";

function fakeSocket() {
  const messages = [];
  return {
    messages,
    readyState: WebSocket.OPEN,
    send(text) {
      messages.push(JSON.parse(text));
    },
  };
}

async function waitReply(socket, requestId) {
  for (let i = 0; i < 200; i++) {
    const found = socket.messages.find((message) => message.requestId === requestId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`no reply for ${requestId}`);
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test("core.approvals drives the unified request lifecycle (state/check/takeover/handback/deny)", async (t) => {
  const directory = await tempDir(t, "graft-core-approvals-");
  let pending = [
    {
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      tabId: 12,
      url: "https://example.test/login",
      profile: "eval",
      handoff: { message: "Please sign in", startedAt: 1_700_000_000_000, kind: "auth" },
    },
  ];
  const answers = [];
  const focused = [];
  const released = [];
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => pending,
      answerHandoff: (client, tabId, answer) => {
        answers.push([client, tabId, answer]);
        pending = pending.filter((item) => item.tabId !== tabId);
        return true;
      },
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  t.after(() => runtime.close());
  const deps = {
    waiting: runtime,
    hostName: "box",
    focus: (entry) => (focused.push(entry.id), true),
    viewer: {
      viewerUrlFor: (entry) => `https://box.example/remote-view/requests/${entry.id}`,
    },
    releaseLease: async (id) => (released.push(id), { released: true }),
  };
  const socket = fakeSocket();
  const stateId = randomUUID();
  assert.equal(
    handleCoreApprovals(
      socket,
      { kind: "core.approvals", requestId: stateId, action: "state" },
      deps,
    ),
    true,
  );
  const state = await waitReply(socket, stateId);
  assert.equal(state.ok, true);
  assert.equal(state.count, 1);
  const id = state.entries[0].id;
  assert.equal(state.entries[0].request.id, id);

  const checkId = randomUUID();
  handleCoreApprovals(
    socket,
    { kind: "core.approvals", requestId: checkId, action: "check", id },
    deps,
  );
  const checked = await waitReply(socket, checkId);
  assert.equal(checked.result.entry.id, id);

  const takeId = randomUUID();
  handleCoreApprovals(
    socket,
    { kind: "core.approvals", requestId: takeId, action: "takeover", id },
    deps,
  );
  const taken = await waitReply(socket, takeId);
  assert.equal(taken.result.action, "takeover");
  assert.equal(taken.result.humanControl, true);
  assert.match(taken.result.viewerUrl, /remote-view\/requests/);

  const backId = randomUUID();
  handleCoreApprovals(
    socket,
    { kind: "core.approvals", requestId: backId, action: "handback", id },
    deps,
  );
  const back = await waitReply(socket, backId);
  assert.equal(back.result.released, true);
  assert.deepEqual(released, [id]);
  assert.deepEqual(answers, [], "takeover/handback do not answer the request");

  const denyId = randomUUID();
  handleCoreApprovals(
    socket,
    { kind: "core.approvals", requestId: denyId, action: "deny", id },
    deps,
  );
  const denied = await waitReply(socket, denyId);
  assert.equal(denied.result.answer, "cancelled");
  assert.deepEqual(answers, [["11111111-1111-4111-8111-111111111111", 12, "cancelled"]]);
  assert.deepEqual(focused, [], "viewer link avoids focusing");
});

test("core.approvals cannot mint a carryover approval grant (human /approvals only)", async (t) => {
  const directory = await tempDir(t, "graft-core-approvals-carryover-");
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => [
        {
          clientInstanceId: "11111111-1111-4111-8111-111111111111",
          tabId: 12,
          url: "https://x.com/login",
          profile: "eval",
          handoff: { message: "Please sign in", startedAt: 1_700_000_000_000, kind: "auth" },
        },
      ],
      answerHandoff: () => true,
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  t.after(() => runtime.close());
  runtime.sync();
  const [entry] = runtime.queue.list();
  registerCarryoverProposal(
    directory,
    {
      sourceHost: "mac-host",
      sourceProfile: "mac-profile",
      destHost: "box-host",
      destProfile: "eval",
      origins: ["https://x.com"],
      site: "x.com",
      account: "@acct",
      requestId: entry.id,
    },
    Date.now(),
  );
  const socket = fakeSocket();
  const requestId = randomUUID();
  handleCoreApprovals(
    socket,
    { kind: "core.approvals", requestId, action: "approve-carryover", id: entry.id },
    { waiting: runtime, directory, hostName: "box-host" },
  );
  const reply = await waitReply(socket, requestId);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /HUMAN_APPROVAL_REQUIRED/);
  assert.equal(runtime.queue.list().length, 1);
});

test("core.patches reads the selected daemon's patches directory and connection file", async (t) => {
  const directory = await tempDir(t, "graft-core-patches-");
  await mkdir(join(directory, "patches", "digest"), { recursive: true });
  await writeFile(join(directory, "patches", "digest", "index.html"), "<p>digest</p>");
  await writeFile(
    join(directory, "patches-connection.json"),
    JSON.stringify({ url: "http://127.0.0.1:5555/patches/", origin: "http://127.0.0.1:5555" }),
  );
  const socket = fakeSocket();
  const listId = randomUUID();
  handleCorePatches(socket, { kind: "core.patches", requestId: listId, action: "list" }, directory);
  const listed = await waitReply(socket, listId);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.patches, [
    { slug: "digest", url: "http://127.0.0.1:5555/patches/digest/" },
  ]);
  const openId = randomUUID();
  handleCorePatches(
    socket,
    { kind: "core.patches", requestId: openId, action: "open", slug: "digest" },
    directory,
  );
  const opened = await waitReply(socket, openId);
  assert.equal(opened.patches[0].url, "http://127.0.0.1:5555/patches/digest/");
});

test("core.triggers creates, lists and deletes in the selected daemon's data directory", async (t) => {
  const directory = await tempDir(t, "graft-core-triggers-");
  const socket = fakeSocket();
  const createId = randomUUID();
  handleCoreTriggers(
    socket,
    {
      kind: "core.triggers",
      requestId: createId,
      action: "create",
      on: "url",
      match: "remote.example",
      webhook: "https://hooks.example.test/x",
    },
    directory,
  );
  const created = await waitReply(socket, createId);
  assert.equal(created.ok, true);
  assert.equal(created.trigger.match, "remote.example");
  const listId = randomUUID();
  handleCoreTriggers(
    socket,
    { kind: "core.triggers", requestId: listId, action: "list" },
    directory,
  );
  const listed = await waitReply(socket, listId);
  assert.equal(listed.triggers.length, 1);
  const deleteId = randomUUID();
  handleCoreTriggers(
    socket,
    { kind: "core.triggers", requestId: deleteId, action: "delete", id: created.trigger.id },
    directory,
  );
  const deleted = await waitReply(socket, deleteId);
  assert.equal(deleted.removed, true);
});

test("core.sites returns the daemon-side mapped registry", async (t) => {
  const home = await tempDir(t, "graft-core-sites-");
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
  });
  await mkdir(join(home, "sites", "remote.example"), { recursive: true });
  await writeFile(
    join(home, "sites", "remote.example", "model.json"),
    JSON.stringify({
      version: 1,
      site: "remote.example",
      title: "Remote",
      generatedAt: "2026-12-18T00:00:00.000Z",
      origins: ["https://remote.example"],
      security: [],
      operations: [
        {
          id: "getThing",
          summary: "Get thing",
          method: "GET",
          origin: "https://remote.example",
          path: "/api/thing",
          kind: "rest",
          params: [],
          responses: {},
          role: "read",
          security: [],
          dependencies: [],
          confidence: 1,
          bucket: "high",
          flags: [],
          sampleCount: 1,
          sources: [],
          pageUrls: [],
          samples: [],
        },
      ],
      pages: [],
      channels: [],
      components: {},
      noise: [],
      stats: { exchanges: 1, kept: 1, captures: [] },
    }),
  );
  const socket = fakeSocket();
  const requestId = randomUUID();
  handleCoreSites(socket, { kind: "core.sites", requestId });
  const reply = await waitReply(socket, requestId);
  assert.equal(reply.ok, true);
  assert.equal(reply.sites[0].site, "remote.example");
});
