import test from "node:test";
import assert from "node:assert/strict";

import { isPidAlive, parseDaemonLifecycleFlags, watchOwnerPid } from "../dist/lifecycle-flags.js";

test("parseDaemonLifecycleFlags parses flags and env vars", () => {
  assert.deepEqual(parseDaemonLifecycleFlags([], {}), { requireExistingDaemon: false });
  assert.deepEqual(
    parseDaemonLifecycleFlags(["--require-existing-daemon", "--owner-pid", "1234"], {}),
    { requireExistingDaemon: true, ownerPid: 1234 },
  );
  assert.deepEqual(parseDaemonLifecycleFlags(["--owner-pid=5678"], {}), {
    requireExistingDaemon: false,
    ownerPid: 5678,
  });
  assert.deepEqual(
    parseDaemonLifecycleFlags([], { GRAFT_REQUIRE_EXISTING_DAEMON: "1", GRAFT_OWNER_PID: "42" }),
    { requireExistingDaemon: true, ownerPid: 42 },
  );
  assert.throws(() => parseDaemonLifecycleFlags(["--owner-pid", "abc"], {}), /INVALID_INPUT/);
  assert.throws(() => parseDaemonLifecycleFlags(["--owner-pid"], {}), /INVALID_INPUT/);
});

test("isPidAlive handles alive, EPERM, and ESRCH", () => {
  assert.equal(
    isPidAlive(123, () => true),
    true,
  );
  assert.equal(
    isPidAlive(123, () => {
      throw Object.assign(new Error("perm"), { code: "EPERM" });
    }),
    true,
  );
  assert.equal(
    isPidAlive(123, () => {
      throw Object.assign(new Error("missing"), { code: "ESRCH" });
    }),
    false,
  );
  assert.equal(isPidAlive(0), false);
});

test("watchOwnerPid invokes callback once when owner disappears", async () => {
  let alive = true;
  let exits = 0;
  const stop = watchOwnerPid(
    999999,
    () => {
      exits += 1;
    },
    { intervalMs: 10, isAlive: () => alive },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(exits, 0);
  alive = false;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(exits, 1);
  stop();
});
