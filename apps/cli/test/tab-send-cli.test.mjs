// End-to-end `graft tab send --to <remote>` against fake local and remote daemons: preview and
// send sanitized tabs/public abilities/notes, require the remote receipt, never close the local
// source tab, and fail cleanly on remote refusal or an unknown target.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { startFakeDaemon } from "./fake-daemon.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const TABS = [
  {
    id: 1,
    title: "Sign in",
    url: "https://www.example.com/login?token=urlsecret&utm_source=mail#frag",
    active: true,
    graftUi: false,
    groupId: 5,
  },
  {
    id: 2,
    title: "Graft",
    url: "https://graft.example.com/ui",
    active: false,
    graftUi: true,
    groupId: 5,
  },
  {
    id: 3,
    title: "Paper",
    url: "https://www.example.com/paper?X-Amz-Signature=abc&session=xyz&keep=1",
    active: false,
    graftUi: false,
    groupId: 5,
  },
  {
    id: 4,
    title: "Other",
    url: "https://other.example.org/x?token=othersecret",
    active: false,
    graftUi: false,
    groupId: null,
  },
];
const GROUPS = [{ groupId: 5, title: "Research" }];

function countHandoff(message) {
  const abilities = (message.sites ?? []).reduce(
    (total, site) => total + (site.abilities?.length ?? 0),
    0,
  );
  const notes = (message.sites ?? []).reduce((total, site) => total + (site.notes?.length ?? 0), 0);
  return {
    kind: "core.tab.receive.result",
    ok: true,
    opened: message.tabs?.length ?? 0,
    tabs: message.tabs?.length ?? 0,
    abilities,
    notes,
  };
}

async function setup(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), "graft-tab-send-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const siteHome = join(home, "site-home");
  const siteDir = join(siteHome, "sites", "example.com");
  await mkdir(join(siteDir, "abilities"), { recursive: true });
  await writeFile(
    join(siteDir, "abilities", "read-inbox.json"),
    JSON.stringify({
      name: "read-inbox",
      site: "example.com",
      description: "Read messages",
      effect: "read",
      inputs: {
        type: "object",
        properties: {
          folder: { type: "string" },
          token: { type: "string" },
          format: { type: "string" },
        },
      },
      ways: [{ kind: "api", operation: "listMessages" }],
    }),
  );
  await writeFile(
    join(siteDir, "notes.json"),
    JSON.stringify({
      facts: [
        { kind: "quirk", key: "polling", value: "Checkout refreshes slowly" },
        { kind: "selector", key: "login", value: "form.login" },
        { kind: "quirk", key: "token", value: "abc" },
        { kind: "quirk", key: "hint", value: "use token=topsecretvalue here" },
      ],
    }),
  );
  const remote = await startFakeDaemon(join(home, "remote-data"), {
    invite: true,
    results: { "core.tab.receive": options.remoteResult ?? countHandoff },
    ...(options.remoteOptions ?? {}),
  });
  const data = join(home, "data");
  mkdirSync(data, { recursive: true });
  const remotesPath = join(data, "remotes.json");
  writeFileSync(
    remotesPath,
    JSON.stringify({
      remotes: [
        {
          name: "laptop",
          url: remote.endpoint,
          token: "remote-token-secret",
          createdAt: new Date(0).toISOString(),
          ...(options.remoteEntry ?? {}),
        },
      ],
    }),
  );
  chmodSync(remotesPath, 0o600);
  const local = await startFakeDaemon(data, {
    results: {
      "core.browser.run": () => ({
        kind: "core.browser.result",
        value: { tabs: TABS, groups: GROUPS },
      }),
    },
  });
  t.after(async () => {
    await local.close();
    await remote.close();
  });
  const env = { GRAFT_DATA_DIR: data, SITE_TO_API_HOME: siteHome };
  return { home, data, local, remote, env };
}

async function graft(env, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], {
      env: {
        ...process.env,
        GRAFT_DATA_DIR: env.GRAFT_DATA_DIR,
        SITE_TO_API_HOME: env.SITE_TO_API_HOME,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

function assertNoSecret(text, label) {
  for (const secret of [
    "urlsecret",
    "othersecret",
    "topsecretvalue",
    "remote-token-secret",
    "X-Amz-Signature",
    "session=xyz",
  ])
    assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
}

function assertNoSourceClose(local) {
  const cells = local.messages.filter((message) => message.kind === "core.browser.run");
  assert.equal(cells.length, 1);
  assert.match(cells[0].code, /browser\.tabs\(\)/);
  assert.ok(!/closeTab|browser\.close|tabs\.remove|close\(/.test(cells[0].code));
}

test("preview shows sanitized tabs, public abilities/notes and never contacts the remote", async (t) => {
  const { local, remote, env } = await setup(t);
  const preview = await graft(env, ["tab", "send", "--to", "laptop", "--preview", "--json"]);
  assert.equal(preview.code, 0, preview.stderr);
  assertNoSecret(preview.stdout + preview.stderr, "preview");
  const body = JSON.parse(preview.stdout);
  assert.deepEqual(body.summary, { tabs: 1, abilities: 1, notes: 3 });
  assert.equal(body.tabs.length, 1);
  assert.equal(body.tabs[0].url, "https://www.example.com/login?utm_source=mail");
  assert.equal(body.tabs[0].groupTitle, "Research");
  assert.equal(body.sites[0].site, "example.com");
  assert.equal(body.sites[0].abilities[0].name, "read-inbox");
  assert.deepEqual(body.sites[0].abilities[0].inputs.properties, {
    folder: { type: "string" },
    format: { type: "string" },
  });
  assert.ok(!body.sites[0].notes.some((note) => note.key === "token"));
  assert.match(body.sites[0].notes.find((note) => note.key === "hint").value, /<redacted>/);
  assert.equal(remote.messages.filter((message) => message.kind === "core.tab.receive").length, 0);
  assertNoSourceClose(local);

  const text = await graft(env, ["tab", "send", "--to", "laptop", "--tab", "4", "--preview"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Preview for laptop: 1 tab\(s\), 0 abilities, 0 notes\./);
  assert.match(text.stdout, /- https:\/\/other\.example\.org\/x\n/);
  assertNoSecret(text.stdout + text.stderr, "text preview");
});

test("send waits for the remote receipt, opens sanitized tabs and keeps the source tab", async (t) => {
  const { local, remote, env } = await setup(t);
  const sent = await graft(env, ["tab", "send", "--to", "laptop", "--json"]);
  assert.equal(sent.code, 0, sent.stderr);
  assertNoSecret(sent.stdout + sent.stderr, "send output");
  const result = JSON.parse(sent.stdout);
  assert.equal(result.remote, "laptop");
  assert.equal(result.ok, true);
  assert.equal(result.opened, 1);
  assert.equal(result.tabs, 1);
  assert.equal(result.abilities, 1);
  assert.equal(result.notes, 3);
  const requests = remote.messages.filter((message) => message.kind === "core.tab.receive");
  assert.equal(requests.length, 1);
  const message = requests[0];
  assert.equal(result.requestId, message.requestId);
  const hello = remote.messages.find((entry) => entry.kind === "core.hello");
  assert.equal(hello.token, "invite-test-token");
  assert.equal(remote.authorizations[0], "Bearer remote-token-secret");
  assert.equal(message.from, process.env.HOSTNAME || "graft-cli");
  assert.equal(message.tabs[0].url, "https://www.example.com/login?utm_source=mail");
  assert.equal(message.sites[0].abilities[0].name, "read-inbox");
  assertNoSecret(JSON.stringify(message), "remote request");
  assertNoSourceClose(local);
});

test("--group sends every sanitized http tab in the group", async (t) => {
  const { local, remote, env } = await setup(t);
  const sent = await graft(env, ["tab", "send", "--to", "laptop", "--group", "Research", "--json"]);
  assert.equal(sent.code, 0, sent.stderr);
  assertNoSecret(sent.stdout + sent.stderr, "group output");
  const requests = remote.messages.filter((message) => message.kind === "core.tab.receive");
  assert.equal(requests.length, 1);
  const message = requests[0];
  assert.deepEqual(
    message.tabs.map((tab) => tab.url),
    ["https://www.example.com/login?utm_source=mail", "https://www.example.com/paper?keep=1"],
  );
  assert.ok(message.tabs.every((tab) => tab.groupTitle === "Research"));
  assert.equal(JSON.parse(sent.stdout).opened, 2);
  assertNoSourceClose(local);
});

test("a remote refusal fails the command and never closes the source tab", async (t) => {
  const { local, remote, env } = await setup(t, {
    remoteResult: () => ({
      kind: "core.tab.receive.result",
      ok: false,
      opened: 0,
      tabs: 0,
      abilities: 0,
      notes: 0,
      error: "refused: forbidden field at payload.sites[0]",
    }),
  });
  const sent = await graft(env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(sent.code, 0);
  assert.match(sent.stderr, /refused: forbidden field/);
  assert.ok(!sent.stdout.includes("Sent "));
  assert.equal(remote.messages.filter((message) => message.kind === "core.tab.receive").length, 1);
  assertNoSourceClose(local);
});

test("missing --to prints usage and unknown remotes never leak configured tokens", async (t) => {
  const { local, remote, env } = await setup(t);
  const missing = await graft(env, ["tab", "send"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Usage: graft tab send --to <remote>/);
  const unknown = await graft(env, ["tab", "send", "--to", "missing"]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /Unknown remote "missing"/);
  assert.match(unknown.stderr, /graft remote add/);
  assert.ok(!unknown.stderr.includes("remote-token-secret"));
  assert.equal(remote.messages.filter((message) => message.kind === "core.tab.receive").length, 0);
  assert.equal(local.messages.filter((message) => message.kind === "core.browser.run").length, 0);
});

test("tab send journals intent and result without secrets, and outcome-unknown when the socket drops", async (t) => {
  const ok = await setup(t);
  const sent = await graft(ok.env, ["tab", "send", "--to", "laptop", "--json"]);
  assert.equal(sent.code, 0, sent.stderr);
  const result = JSON.parse(sent.stdout);
  const journalText = await readFile(join(ok.data, "remote-task-journal.jsonl"), "utf8");
  assertNoSecret(journalText, "task journal");
  const entries = journalText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    entries.map((entry) => entry.phase),
    ["intent", "result"],
  );
  assert.equal(entries[0].requestId, result.requestId);
  assert.equal(entries[1].requestId, result.requestId);
  assert.equal(entries[1].summary.ok, true);
  assert.equal(entries[1].summary.opened, 1);

  const dropped = await setup(t, {
    remoteOptions: {
      onMessage: (message, socket) => {
        if (message.kind === "core.tab.receive") socket.terminate();
      },
    },
  });
  const failed = await graft(dropped.env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(failed.code, 0);
  assertNoSecret(failed.stdout + failed.stderr, "dropped send output");
  const dropJournal = await readFile(join(dropped.data, "remote-task-journal.jsonl"), "utf8");
  assertNoSecret(dropJournal, "dropped journal");
  const dropEntries = dropJournal
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    dropEntries.map((entry) => entry.phase),
    ["intent", "outcome-unknown"],
  );
  assert.match(dropEntries[1].error, /No definitive remote receipt/);
});

test("a remote outcome-unknown after submit is journaled with last step/postcondition and blocks blind replay", async (t) => {
  const postcondition = { kind: "text", selector: "#status", contains: "Saved" };
  const receipt = {
    effect: "unverifiable",
    outcome: "unknown",
    verification: "unknown",
    next: "Inspect the result before retrying. The input may have been delivered.",
  };
  const uncertainResult = () => ({
    kind: "core.tab.receive.result",
    ok: false,
    opened: 0,
    tabs: 1,
    abilities: 0,
    notes: 0,
    error:
      "OUTCOME_UNKNOWN: a previous attempt with this request id may already have run; " +
      "inspect the postcondition or ask the human before retrying with a new request.",
    actionReceipt: receipt,
    lastVerifiedStep: {
      id: "submit-order",
      action: "submit",
      idempotent: false,
      status: "unverified",
      receipt,
      postcondition,
    },
    uncertain: {
      outcome: "outcome-unknown",
      stepId: "submit-order",
      reason: "disconnect immediately after submit",
      receipt,
      postcondition,
      next: "inspect_postcondition",
    },
  });
  const fx = await setup(t, { remoteResult: uncertainResult });
  const first = await graft(fx.env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(first.code, 0);
  assert.match(first.stderr, /OUTCOME_UNKNOWN/);
  assertNoSecret(first.stdout + first.stderr, "uncertain output");
  const journalText = await readFile(join(fx.data, "remote-task-journal.jsonl"), "utf8");
  assertNoSecret(journalText, "uncertain journal");
  const entries = journalText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    entries.map((entry) => entry.phase),
    ["intent", "outcome-unknown"],
  );
  const last = entries[1];
  assert.equal(last.actionReceipt.effect, "unverifiable");
  assert.equal(last.lastVerifiedStep.id, "submit-order");
  assert.equal(last.lastVerifiedStep.idempotent, false);
  assert.deepEqual(last.lastVerifiedStep.postcondition, postcondition);
  assert.equal(last.uncertain.outcome, "outcome-unknown");
  assert.equal(last.uncertain.next, "inspect_postcondition");
  assert.deepEqual(last.uncertain.postcondition, postcondition);
  const requestId = entries[0].requestId;
  assert.equal(entries[1].requestId, requestId);

  const requestsBefore = () =>
    fx.remote.messages.filter((message) => message.kind === "core.tab.receive").length;
  assert.equal(requestsBefore(), 1);
  const blind = await graft(fx.env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(blind.code, 0);
  assert.match(blind.stderr, /OUTCOME_UNKNOWN: the previous write to laptop/);
  assert.match(blind.stderr, /inspect the postcondition first/);
  assert.equal(requestsBefore(), 1, "a blind retry never reaches the remote");

  const sameId = await graft(fx.env, ["tab", "send", "--to", "laptop", "--request-id", requestId]);
  assert.notEqual(sameId.code, 0);
  assert.equal(requestsBefore(), 2, "the same request id is an idempotent receipt replay");
  const afterReplay = (await readFile(join(fx.data, "remote-task-journal.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(afterReplay.at(-1).taskId, entries[0].taskId, "replay stays in one task");

  const checked = await graft(fx.env, ["tab", "send", "--to", "laptop", "--outcome-checked"]);
  assert.notEqual(checked.code, 0);
  assert.equal(requestsBefore(), 3, "an explicitly inspected outcome may retry");
  const reconciledIndex = JSON.parse(
    await readFile(join(fx.data, "remote-task-index.json"), "utf8"),
  );
  assert.equal(
    reconciledIndex.operations[requestId].state,
    "reconciled",
    "--outcome-checked reconciles the prior unresolved operation before the new attempt",
  );

  const badId = await graft(fx.env, [
    "tab",
    "send",
    "--to",
    "laptop",
    "--request-id",
    "not-a-uuid",
  ]);
  assert.notEqual(badId.code, 0);
  assert.match(badId.stderr, /--request-id needs a UUID/);
});

test("an explicit --request-id is sent to the remote and journaled as the idempotency key", async (t) => {
  const { remote, env, data } = await setup(t);
  const requestId = "44444444-4444-4444-8444-444444444444";
  const sent = await graft(env, [
    "tab",
    "send",
    "--to",
    "laptop",
    "--request-id",
    requestId,
    "--json",
  ]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(JSON.parse(sent.stdout).requestId, requestId);
  const message = remote.messages.find((entry) => entry.kind === "core.tab.receive");
  assert.equal(message.requestId, requestId);
  const entries = (await readFile(join(data, "remote-task-journal.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries[0].requestId, requestId);
  assert.equal(entries[1].requestId, requestId);
  assert.equal(entries[1].phase, "result");
});

test("destination profile is carried explicitly and an unauthorized profile fails closed before connecting", async (t) => {
  const echoed = (message) => ({
    ...countHandoff(message),
    ...(message.profile ? { profile: message.profile } : {}),
  });
  const fx = await setup(t, {
    remoteResult: echoed,
    remoteEntry: { profiles: ["work", "eval"], profile: "work" },
  });
  const defaulted = await graft(fx.env, ["tab", "send", "--to", "laptop", "--json"]);
  assert.equal(defaulted.code, 0, defaulted.stderr);
  const defaultResult = JSON.parse(defaulted.stdout);
  assert.equal(defaultResult.profile, "work");
  assert.equal(defaultResult.receipt.status, "verified");
  assert.equal(defaultResult.receipt.guarantee, "durable_boundary");
  const firstRequest = fx.remote.messages.find((message) => message.kind === "core.tab.receive");
  assert.equal(firstRequest.profile, "work");
  const index = JSON.parse(await readFile(join(fx.data, "remote-task-index.json"), "utf8"));
  assert.equal(index.operations[firstRequest.requestId].state, "confirmed");
  assert.equal(index.operations[firstRequest.requestId].receiptStatus, "verified");
  assert.equal(index.operations[firstRequest.requestId].profile.id, "work");

  const explicit = await graft(fx.env, [
    "tab",
    "send",
    "--to",
    "laptop",
    "--browser",
    "eval",
    "--json",
  ]);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).profile, "eval");
  const requests = fx.remote.messages.filter((message) => message.kind === "core.tab.receive");
  assert.equal(requests.at(-1).profile, "eval");
  const sourceCells = () => fx.local.messages.filter(({ kind }) => kind === "core.browser.run");
  assert.equal(sourceCells().at(-1).browser, undefined);
  const beforeSource = sourceCells().length;

  const before = requests.length;
  const denied = await graft(fx.env, ["tab", "send", "--to", "laptop", "--browser", "other"]);
  assert.notEqual(denied.code, 0);
  assert.match(denied.stdout + denied.stderr, /REMOTE_PROFILE_DENIED/);
  assert.equal(
    fx.remote.messages.filter((message) => message.kind === "core.tab.receive").length,
    before,
    "an unauthorized destination profile never reaches the remote",
  );
  assert.equal(
    sourceCells().length,
    beforeSource,
    "denied destination is refused before reading tabs",
  );
});

test("a multi-profile remote without a default requires --browser and fails closed without it", async (t) => {
  const fx = await setup(t, {
    remoteEntry: { profiles: ["work", "eval"] },
  });
  const missing = await graft(fx.env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout + missing.stderr, /REMOTE_PROFILE_REQUIRED/);
  assert.equal(
    fx.remote.messages.filter((message) => message.kind === "core.tab.receive").length,
    0,
  );
});

test("an unavailable journal fails closed before any remote request is sent", async (t) => {
  const fx = await setup(t);
  await mkdir(join(fx.data, "remote-task-index.json"), { recursive: true });
  const refused = await graft(fx.env, ["tab", "send", "--to", "laptop"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout + refused.stderr, /JOURNAL_UNAVAILABLE|REMOTE_TASK_INDEX_CORRUPT/);
  assert.equal(
    fx.remote.messages.filter((message) => message.kind === "core.tab.receive").length,
    0,
    "nothing is dispatched when the durable journal cannot be persisted",
  );
});

test("repeated receipt query after restart keeps the task and state", async (t) => {
  const { remote, env, data } = await setup(t);
  const requestId = "55555555-5555-4555-8555-555555555555";
  const first = await graft(env, [
    "tab",
    "send",
    "--to",
    "laptop",
    "--request-id",
    requestId,
    "--json",
  ]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).receipt.status, "verified");
  const second = await graft(env, [
    "tab",
    "send",
    "--to",
    "laptop",
    "--request-id",
    requestId,
    "--json",
  ]);
  assert.equal(second.code, 0, second.stderr);
  const index = JSON.parse(await readFile(join(data, "remote-task-index.json"), "utf8"));
  const op = index.operations[requestId];
  assert.equal(op.state, "confirmed");
  assert.equal(op.taskId, JSON.parse(first.stdout).taskId ?? op.taskId);
  assert.equal(
    remote.messages.filter((message) => message.kind === "core.tab.receive").length,
    2,
    "the same request id replays the remote receipt ledger instead of creating a new operation",
  );
});
