import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  pnpmCommand,
  pnpmMissingMessage,
  requirePnpm,
  resolvePnpm,
  runCommand,
} from "./setup-process.mjs";

test("a setup step runs a path with spaces and metacharacters without a shell", () => {
  const root = mkdtempSync(join(tmpdir(), "graft setup-"));
  try {
    const folder = join(root, "Application Support", "graft; touch injected");
    mkdirSync(folder, { recursive: true });
    const script = join(folder, "step.mjs");
    writeFileSync(
      script,
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));",
    );
    const output = runCommand(process.execPath, [script, "arg with spaces"], {
      cwd: root,
      encoding: "utf8",
    });
    // macOS /tmp is a symlink to /private/tmp: process.cwd() reports the real path, so compare
    // realpaths rather than the mkdtemp spelling.
    assert.deepEqual(JSON.parse(output), { argv: ["arg with spaces"], cwd: realpathSync(root) });
    assert.equal(existsSync(join(root, "injected")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pnpm is the .cmd shim on Windows and a plain command elsewhere", () => {
  assert.equal(pnpmCommand("win32"), "pnpm.cmd");
  assert.equal(pnpmCommand("darwin"), "pnpm");
  assert.equal(pnpmCommand("linux"), "pnpm");
});

const resolverDeps = (present, over = {}) => ({
  platform: "linux",
  env: { PATH: "/usr/bin" },
  homeDir: "/home/tester",
  nodeDir: "/usr/bin",
  exists: (path) => present.has(path),
  ...over,
});

test("the pnpm resolver finds pnpm on PATH", () => {
  const found = resolvePnpm(resolverDeps(new Set(["/usr/bin/pnpm"])));
  assert.deepEqual(found, { command: "/usr/bin/pnpm", args: [] });
});

test("absent from PATH but present at a known location: the resolver finds it there", () => {
  // A non-login shell's PATH lacks ~/.local/bin; the resolver must not die with spawn ENOENT.
  const known = join("/home/tester", ".local", "bin", "pnpm");
  const found = resolvePnpm(resolverDeps(new Set([known])));
  assert.deepEqual(found, { command: known, args: [] });
});

test("absent everywhere, corepack falls back as the pnpm runner", () => {
  const found = resolvePnpm(resolverDeps(new Set(["/usr/bin/corepack"])));
  assert.deepEqual(found, { command: "/usr/bin/corepack", args: ["pnpm"] });
});

test("absent everywhere: resolver is undefined and requirePnpm names what is missing", () => {
  assert.equal(resolvePnpm(resolverDeps(new Set())), undefined);
  assert.match(pnpmMissingMessage(), /pnpm was not found/);
  assert.match(pnpmMissingMessage(), /corepack/);
  assert.throws(() => requirePnpm(resolverDeps(new Set())), /pnpm was not found/);
});
