// The daemon's managed-profile port lookup for the loopback CDP fallback: a profile launched by
// `graft browsers launch` records its debugging port and extension instance id in profiles.json;
// a browser whose profile is not bound (a stock everyday Chrome) finds no port, so the fallback
// answers unavailable and the engine hands the step to the user instead.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { managedLoopbackPort, createManagedLoopbackHandler } =
  await import("../dist/loopback-cdp.js");

test("a managed profile is found by its extension instance id", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-loopback-"));
  try {
    await writeFile(
      join(home, "profiles.json"),
      JSON.stringify({
        profiles: {
          work: { name: "work", port: 21005, clientInstanceId: "CI-1", managed: true },
          play: { name: "play", port: 21006, managed: true },
        },
      }),
    );
    assert.equal(await managedLoopbackPort(home, "CI-1"), 21005);
    assert.equal(await managedLoopbackPort(home, "CI-none"), undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a browser named in browser-names.json finds its profile even without a bound id", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-loopback-"));
  try {
    await writeFile(
      join(home, "profiles.json"),
      JSON.stringify({ profiles: { play: { name: "play", port: 21006 } } }),
    );
    await writeFile(join(home, "browser-names.json"), JSON.stringify({ "CI-2": "play" }));
    assert.equal(await managedLoopbackPort(home, "CI-2"), 21006);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a broken or missing port, or no state at all, is unavailable", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-loopback-"));
  try {
    assert.equal(await managedLoopbackPort(home, "CI-1"), undefined);
    await writeFile(
      join(home, "profiles.json"),
      JSON.stringify({
        profiles: { bad: { name: "bad", port: "not-a-port", clientInstanceId: "CI-1" } },
      }),
    );
    assert.equal(await managedLoopbackPort(home, "CI-1"), undefined);
    await writeFile(join(home, "profiles.json"), "{ not json");
    assert.equal(await managedLoopbackPort(home, "CI-1"), undefined);
    // The handler built on that state answers unavailable honestly, never throws.
    const handler = createManagedLoopbackHandler(home, "CI-1");
    assert.deepEqual(await handler({ action: "probe", targetId: "T" }), { available: false });
    await assert.rejects(
      handler({ action: "command", targetId: "T", method: "Page.enable" }),
      /LOOPBACK_CDP_UNAVAILABLE/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
