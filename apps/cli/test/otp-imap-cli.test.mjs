import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = "IMAP_APP_PASSWORD_MUST_NEVER_LEAK";

function runCli(args, env, input) {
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
    if (input !== undefined) child.stdin.end(input);
  });
}

test("optional otp fetch --imap is opt-in, rejects --password, and never prints credentials", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-otp-imap-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { GRAFT_DATA_DIR: join(home, "data") };

  const help = await runCli(["otp", "--help"], env);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: graft otp fill/);
  assert.match(help.stdout, /otp fetch --imap/);
  assert.match(help.stdout, /GRAFT_IMAP_PASSWORD or --stdin/);
  assert.match(help.stdout, /never stored/i);

  const rejected = await runCli(
    [
      "otp",
      "fetch",
      "--imap",
      "--host",
      "127.0.0.1",
      "--user",
      "me@example.com",
      "--password",
      SECRET,
    ],
    env,
  );
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /--password is not accepted/);
  assert.ok(!(rejected.stdout + rejected.stderr).includes(SECRET));

  const missing = await runCli(
    [
      "otp",
      "fetch",
      "--imap",
      "--host",
      "127.0.0.1",
      "--user",
      "me@example.com",
      "--timeout",
      "200",
    ],
    env,
  );
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout + missing.stderr, /MISSING_CREDENTIALS|missing password/);
  const namesOnly = await runCli(["otp", "fetch", "--imap"], {
    ...env,
    GRAFT_IMAP_HOST: "",
    GRAFT_IMAP_USER: "",
    GRAFT_IMAP_PASSWORD: SECRET,
  });
  assert.notEqual(namesOnly.code, 0);
  assert.match(namesOnly.stdout + namesOnly.stderr, /MISSING_CREDENTIALS|missing host/);
  assert.ok(!(namesOnly.stdout + namesOnly.stderr).includes(SECRET));
});
