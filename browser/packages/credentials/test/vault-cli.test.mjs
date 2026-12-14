// The opt-in local vault CLI bridge: synthetic fixture secrets only. These
// tests put fake `op` / `bw` / `pass-cli` executables on PATH and prove the
// password (a) is handed only to the engine login answer, (b) never reaches
// logs, details, argv or disk, (c) is refused on an origin mismatch, and
// (d) falls back cleanly when the CLI is absent or locked.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  handleCredentialRequest,
  lookupVaultLogin,
  parseVaultCliConfig,
  scrubVaultText,
  vaultMissDetail,
} from "../dist/index.js";

const SECRET = "fixture-secret-must-never-leak-42";
// The fake CLIs append every argv they receive here; a secret must never land
// in it (argv is visible in process listings on some systems).
const argvLog = join(tmpdir(), `vault-argv-${process.pid}.log`);

const FAKE_PREAMBLE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
if (process.env.FAKE_ARGV_LOG) appendFileSync(process.env.FAKE_ARGV_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const SECRET = ${JSON.stringify(SECRET)};
const mode = process.env.FAKE_MODE ?? "found";
const args = process.argv.slice(2);
const origin = mode === "mismatch" ? "https://other.example.net/login" : "https://example.com/login";
function fail(text) { process.stderr.write(text); process.exit(3); }
`;

const FAKE_OP =
  FAKE_PREAMBLE +
  `
if (args[0] === "whoami") {
  if (mode === "locked") fail("not signed in; last secret was " + SECRET);
  console.log(JSON.stringify({ email: "alice@example.com" }));
} else if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify([{ id: "item-1", title: "Example login", urls: [{ href: origin }] }]));
} else if (args[0] === "item" && args[1] === "get") {
  console.log(JSON.stringify({
    id: args[2], title: "Example login", urls: [{ href: origin }],
    fields: [
      { id: "username", purpose: "USERNAME", type: "T", value: "alice@example.com" },
      { id: "password", purpose: "PASSWORD", type: "C", value: SECRET },
    ],
  }));
} else fail("unexpected argv");
`;

const FAKE_BW =
  FAKE_PREAMBLE +
  `
if (args[0] === "status") {
  console.log(JSON.stringify({ status: mode === "locked" ? "locked" : "unlocked", email: "alice@example.com" }));
} else if (args[0] === "list") {
  if (mode === "error") fail("boom, password=" + SECRET + " rejected by " + SECRET);
  console.log(JSON.stringify([{
    id: "bw-1", type: 1, name: "Example login",
    login: { username: "alice@example.com", password: SECRET, uris: [{ uri: origin }] },
  }]));
} else fail("unexpected argv");
`;

const FAKE_PASS =
  FAKE_PREAMBLE +
  `
if (args[0] === "vault") {
  if (mode === "locked") fail("no session; secret=" + SECRET);
  console.log(JSON.stringify([{ share_id: "share-1", name: "Personal" }]));
} else if (args[0] === "item" && args[1] === "list") {
  console.log(JSON.stringify({
    items: [{ id: "item-1", title: "Example login", content: { type: "login", urls: [origin] } }],
    folders: [],
  }));
} else if (args[0] === "item" && args[1] === "view") {
  console.log(JSON.stringify({
    id: "item-1", title: "Example login",
    content: { type: "login", username: "alice@example.com", password: SECRET, urls: [origin] },
  }));
} else fail("unexpected argv");
`;

async function fakeBinDir() {
  const bin = await mkdtemp(join(tmpdir(), "vault-fake-bin-"));
  for (const [name, body] of [
    ["op", FAKE_OP],
    ["bw", FAKE_BW],
    ["pass-cli", FAKE_PASS],
  ]) {
    const path = join(bin, name);
    await writeFile(path, body, "utf8");
    await chmod(path, 0o755);
  }
  return bin;
}

function vaultEnv(bin, cli, mode) {
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GRAFT_VAULT_CLI: cli,
    FAKE_MODE: mode,
    FAKE_ARGV_LOG: argvLog,
  };
}

async function captureLogs(run) {
  const lines = [];
  const originals = {};
  const target = globalThis.console;
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    originals[level] = target[level];
    target[level] = (...parts) => lines.push(parts.map(String).join(" "));
  }
  try {
    return { result: await run(), lines };
  } finally {
    for (const level of Object.keys(originals)) target[level] = originals[level];
  }
}

test("default off: no config means the long-standing no-saved-login answer, nothing read", async () => {
  const bin = await fakeBinDir();
  const dir = await mkdtemp(join(tmpdir(), "vault-off-"));
  const env = vaultEnv(bin, "op", "found");
  delete env.GRAFT_VAULT_CLI;
  assert.deepEqual(await lookupVaultLogin("https://example.com/login", undefined, { env }), {
    status: "off",
  });
  assert.deepEqual(
    await handleCredentialRequest(
      { credential: "login", url: "https://example.com/login" },
      dir,
      undefined,
      { env },
    ),
    { provider: null, error: "NO_SAVED_LOGIN", logins: [] },
  );
  assert.deepEqual(parseVaultCliConfig({}), []);
  assert.deepEqual(parseVaultCliConfig({ GRAFT_VAULT_CLI: "op" }), ["op"]);
  assert.deepEqual(parseVaultCliConfig({ GRAFT_VAULT_CLI: " BW, op ,bw,unknown" }), ["bw", "op"]);
});

for (const cli of ["op", "bw", "pass-cli"]) {
  test(`${cli}: a matching unlocked item reaches only the engine login answer`, async () => {
    const bin = await fakeBinDir();
    const dir = await mkdtemp(join(tmpdir(), "vault-found-"));
    const { result: answer, lines } = await captureLogs(() =>
      handleCredentialRequest(
        { credential: "login", url: "https://example.com/login" },
        dir,
        undefined,
        { env: vaultEnv(bin, cli, "found") },
      ),
    );
    assert.equal(answer.provider, `vault:${cli}`);
    assert.equal(answer.logins.length, 1);
    assert.equal(answer.logins[0].username, "alice@example.com");
    // The one sanctioned place the value exists: the engine-bound password field.
    assert.equal(answer.logins[0].password, SECRET);
    const { logins: foundLogins, ...rest } = answer;
    assert.equal(foundLogins.length, 1);
    assert.equal(JSON.stringify(rest).includes(SECRET), false, "secret outside the login answer");
    assert.equal(lines.join("\n").includes(SECRET), false, "secret in a log line");
    const argvSeen = await readFile(argvLog, "utf8").catch(() => "");
    assert.equal(argvSeen.includes(SECRET), false, "secret reached a CLI argv");
    assert.deepEqual(await readdir(dir), [], "nothing written next to the machine data");
  });

  test(`${cli}: an origin mismatch refuses and hands nothing back`, async () => {
    const bin = await fakeBinDir();
    const dir = await mkdtemp(join(tmpdir(), "vault-mismatch-"));
    const lookup = await lookupVaultLogin("https://example.com/login", undefined, {
      env: vaultEnv(bin, cli, "mismatch"),
    });
    assert.equal(lookup.status, "no-match");
    const answer = await handleCredentialRequest(
      { credential: "login", url: "https://example.com/login" },
      dir,
      undefined,
      { env: vaultEnv(bin, cli, "mismatch") },
    );
    assert.deepEqual(answer.logins, []);
    assert.equal(answer.provider, null);
    assert.equal(JSON.stringify(answer).includes(SECRET), false);
  });

  test(`${cli}: locked falls back cleanly with no partial login`, async () => {
    const bin = await fakeBinDir();
    const lookup = await lookupVaultLogin("https://example.com/login", undefined, {
      env: vaultEnv(bin, cli, "locked"),
    });
    assert.deepEqual(lookup, { status: "unavailable", reason: "locked" });
    assert.equal(JSON.stringify(lookup).includes(SECRET), false);
    assert.equal(vaultMissDetail(lookup).includes(SECRET), false);
  });
}

test("absent CLI falls back cleanly, and the next configured CLI is tried", async () => {
  const bin = await fakeBinDir();
  const empty = await mkdtemp(join(tmpdir(), "vault-empty-path-"));
  const absent = await lookupVaultLogin("https://example.com/login", undefined, {
    env: { ...process.env, PATH: empty, GRAFT_VAULT_CLI: "op" },
  });
  assert.deepEqual(absent, { status: "unavailable", reason: "absent" });
  // bw is locked, op is not on PATH here... put both fakes back: order bw -> op.
  const ordered = await lookupVaultLogin("https://example.com/login", undefined, {
    env: { ...vaultEnv(bin, "bw,op", "locked"), FAKE_MODE: "locked" },
  });
  assert.equal(ordered.status, "unavailable");
  const found = await lookupVaultLogin("https://example.com/login", undefined, {
    env: vaultEnv(bin, "bw,op", "found"),
  });
  assert.equal(found.provider, "vault:bw", "first configured CLI with a match wins");
});

test("the account asked for filters matches instead of filling a stranger's login", async () => {
  const bin = await fakeBinDir();
  const wrong = await lookupVaultLogin("https://example.com/login", "bob@example.com", {
    env: vaultEnv(bin, "op", "found"),
  });
  assert.equal(wrong.status, "no-match");
  const right = await lookupVaultLogin("https://example.com/login", "alice@example.com", {
    env: vaultEnv(bin, "op", "found"),
  });
  assert.equal(right.status, "found");
});

test("exception path: a CLI error quoting the secret is scrubbed to a generic reason", async () => {
  const bin = await fakeBinDir();
  const { result: lookup, lines } = await captureLogs(() =>
    lookupVaultLogin("https://example.com/login", undefined, {
      env: vaultEnv(bin, "bw", "error"),
    }),
  );
  assert.deepEqual(lookup, { status: "unavailable", reason: "error" });
  assert.equal(JSON.stringify(lookup).includes(SECRET), false);
  assert.equal(vaultMissDetail(lookup).includes(SECRET), false);
  assert.equal(lines.join("\n").includes(SECRET), false);
  // A runner that throws an error carrying the secret is just as contained.
  const thrown = await lookupVaultLogin("https://example.com/login", undefined, {
    env: vaultEnv(bin, "op", "found"),
    runner: () => Promise.reject(new Error(`kaboom ${SECRET}`)),
  });
  assert.deepEqual(thrown, { status: "unavailable", reason: "error" });
  assert.equal(JSON.stringify(thrown).includes(SECRET), false);
  // And the scrubber itself removes known values and secret-shaped text.
  const scrubbed = scrubVaultText(
    `password=${SECRET} token abcdefghijklmnopqrstuvwxyz0123456789 tail`,
    [SECRET],
  );
  assert.equal(scrubbed.includes(SECRET), false);
  assert.match(scrubbed, /password=\[removed\]/);
});

test("no disk writes during a fill lookup: the working directory stays empty", async () => {
  const bin = await fakeBinDir();
  const watched = await mkdtemp(join(tmpdir(), "vault-watched-cwd-"));
  const previous = process.cwd();
  process.chdir(watched);
  try {
    const lookup = await lookupVaultLogin("https://example.com/login", undefined, {
      env: vaultEnv(bin, "pass-cli", "found"),
    });
    assert.equal(lookup.status, "found");
    assert.deepEqual(await readdir(watched), []);
  } finally {
    process.chdir(previous);
  }
});
