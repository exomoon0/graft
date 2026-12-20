import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "browserkit/dist/args.js";
import { graftCommands, CORE } from "../dist/commands.js";
import { executionDeclaration } from "../dist/execution-location.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function tempHome(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-space-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, dataDir: join(dir, "data"), env: { GRAFT_DATA_DIR: join(dir, "data") } };
}

test("space command is core, declared local-only, and documents shared/isolated/doctor/seed", () => {
  assert.ok(CORE.has("space"));
  assert.ok(CORE.has("profile"));
  assert.deepEqual(executionDeclaration("space"), { location: "local-only", remote: "reject" });
  assert.deepEqual(executionDeclaration("proxy"), { location: "local-only", remote: "reject" });
  const commands = graftCommands({});
  const space = commands.find((command) => command.name === "space");
  assert.ok(space);
  for (const text of [
    /shared/i,
    /isolated/i,
    /--proxy/,
    /exclusive SQLite lease/,
    /space doctor/,
    /space health/,
    /host-only/,
    /never an MCP/,
  ])
    assert.match(space.help, text);
  const profile = commands.find((command) => command.name === "profile");
  assert.ok(profile);
  assert.match(profile.help, /graft profile create/);
  assert.match(profile.help, /Alias for/);
  assert.match(profile.help, /graft profile path/);
  const proxy = commands.find((command) => command.name === "proxy");
  assert.ok(proxy);
  assert.match(proxy.help, /graft proxy check/);
  // CLI-only seed is never an MCP/browser tool surface entry.
  assert.equal(
    commands.some((command) => command.name === "space seed"),
    false,
  );
});

test("CLI shared lifecycle uses default shared Space with lock, stop, and clean errors", async (t) => {
  const { dataDir, env } = await tempHome(t);
  const listed = await runCli(["space", "list", "--json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  const initial = JSON.parse(listed.stdout);
  assert.equal(initial.spaces.length, 1);
  assert.equal(initial.spaces[0].name, "shared");
  assert.equal(initial.spaces[0].kind, "shared");

  const used = await runCli(
    [
      "space",
      "use",
      "shared",
      "--owner",
      "worker-a",
      "--session",
      "space-shared",
      "--ttl",
      "60",
      "--json",
    ],
    env,
  );
  assert.equal(used.code, 0, used.stderr);
  const result = JSON.parse(used.stdout);
  assert.equal(result.space.name, "shared");
  assert.equal(result.session, "space-shared");
  assert.equal(result.browser, null);
  assert.ok(!JSON.stringify(result).includes('token":""'));
  assert.match(result.lease.token, /^[0-9a-f-]{36}$/);

  const blocked = await runCli(["space", "use", "shared", "--owner", "worker-b", "--json"], env);
  assert.equal(blocked.code, 1);
  const blockedText = blocked.stdout + blocked.stderr;
  assert.match(blockedText, /SPACE_LOCKED/);
  assert.match(blockedText, /worker-a/);

  const listedLocked = await runCli(["space", "list", "--json"], env);
  assert.equal(JSON.parse(listedLocked.stdout).spaces[0].locked, true);

  const stopped = await runCli(["space", "stop", "shared", "--json"], env);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).lockCleared, true);
  await assert.rejects(() => access(join(dataDir, "chrome-profiles")), /ENOENT/);

  const removed = await runCli(["space", "remove", "shared"], env);
  assert.equal(removed.code, 2);
  assert.match(removed.stderr, /default Shared Space cannot be removed/);
});

test("CLI isolated Space create/list/stop/remove manages dedicated profile folder without Chrome", async (t) => {
  const { dataDir, env } = await tempHome(t);
  const created = await runCli(
    [
      "space",
      "create",
      "work",
      "--proxy",
      "socks5://127.0.0.1:1080",
      "--timezone",
      "Asia/Kolkata",
      "--locale",
      "en-IN",
      "--json",
    ],
    env,
  );
  assert.equal(created.code, 0, created.stderr);
  const space = JSON.parse(created.stdout).space;
  assert.equal(space.kind, "isolated");
  assert.equal(space.profile, "space-work");
  assert.equal(space.proxyServer, "socks5://127.0.0.1:1080");
  assert.equal(space.timezone, "Asia/Kolkata");
  assert.equal(space.locale, "en-IN");
  await access(join(dataDir, "chrome-profiles", "space-work"));

  const all = await runCli(["space", "create", "quick", "--isolated", "--json"], env);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).space.profile, "space-quick");

  const listed = await runCli(["space", "list", "--json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(
    JSON.parse(listed.stdout).spaces.map((item) => item.name),
    ["shared", "quick", "work"],
  );

  const stopped = await runCli(["space", "stop", "work", "--json"], env);
  assert.equal(stopped.code, 0, stopped.stderr);
  const removed = await runCli(["space", "remove", "work", "--json"], env);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).profileRemoved, true);
  await assert.rejects(() => access(join(dataDir, "chrome-profiles", "space-work")), /ENOENT/);

  // Shared Spaces cannot be seeded: no duplicate profile exists underneath them.
  const sharedSeed = await runCli(
    ["space", "seed", "shared", "--source-profile", "Default", "--domain", "example.com"],
    env,
  );
  assert.equal(sharedSeed.code, 1);
  assert.match(sharedSeed.stderr, /Shared/);
});

test("profile alias lists, creates and removes managed profiles while keeping legacy path", async (t) => {
  const { dataDir, env } = await tempHome(t);
  const created = await runCli(["profile", "create", "demo", "--json"], env);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).name, "demo");
  await access(join(dataDir, "chrome-profiles", "demo"));
  const listed = await runCli(["profile", "list", "--json"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).profiles[0].name, "demo");
  const removed = await runCli(["profile", "remove", "demo"], env);
  assert.equal(removed.code, 0, removed.stderr);
  const legacyPath = await runCli(["profile", "path"], env);
  assert.equal(legacyPath.code, 0, legacyPath.stderr);
  assert.match(legacyPath.stdout, /profile/);
  // `graft browsers` remains untouched and still manages the same profiles.
  const browsersCreate = await runCli(["browsers", "create", "via-browsers"], env);
  assert.equal(browsersCreate.code, 0, browsersCreate.stderr);
});

test("SDK space helpers are exported locally and refuse a remote connection", async (t) => {
  const { dataDir, env } = await tempHome(t);
  const previous = process.env.GRAFT_DATA_DIR;
  process.env.GRAFT_DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previous;
  });
  const sdk = await import("../dist/sdk.js");
  assert.equal(typeof sdk.SpaceManager, "function");
  assert.equal(typeof sdk.classifyAsn, "function");
  const created = await sdk.createLocalSpace("local", "sdkwork", { isolated: true });
  assert.equal(created.kind, "isolated");
  assert.equal(created.profile, "space-sdkwork");
  const listed = await sdk.listLocalSpaces("local");
  assert.ok(listed.some((space) => space.name === "sdkwork"));
  const health = await sdk.localSpaceHealth("local", {
    shared: { observed: true, signedIn: true, loginForm: false },
  });
  assert.equal(health.find((entry) => entry.space === "shared").status, "signed-in");
  await sdk.stopLocalSpace("local", "sdkwork");
  const removed = await sdk.removeLocalSpace("local", "sdkwork");
  assert.equal(removed.removed, true);
  await assert.rejects(() => sdk.listLocalSpaces("box"), /EXECUTION_LOCATION_UNSUPPORTED/);
  await assert.rejects(() => sdk.createLocalSpace("box", "nope"), /local-only/);
  void env;
});

test("space seed refused as host-only when a remote label is active", async () => {
  const remote = graftCommands({ remoteLabel: "remote" }).find(
    (command) => command.name === "space",
  );
  assert.ok(remote);
  await assert.rejects(() => remote.run(parseArgs(["seed", "work"])), /host-only/);
});
