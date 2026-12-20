// CLI ad-block override plumbing: --no-ad-block/--ad-block are boolean flags, and the host
// forwards the explicit opt-out/opt-in (or GRAFT_AD_BLOCK=0) to browser runs.
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { applyAdBlockArgs } from "../dist/adblock-options.js";
import { DaemonHost } from "../dist/host.js";

test("--no-ad-block and --ad-block parse as boolean flags without swallowing the command", () => {
  const off = parseArgs(["repl", "1+1", "--no-ad-block"]);
  assert.equal(off.flags["no-ad-block"], true);
  assert.deepEqual(off.positional, ["repl", "1+1"]);
  const on = parseArgs(["--ad-block", "repl", "1+1"]);
  assert.equal(on.flags["ad-block"], true);
  assert.deepEqual(on.positional, ["repl", "1+1"]);
  const before = parseArgs(["--no-ad-block", "repl", "1+1"]);
  assert.equal(before.flags["no-ad-block"], true);
  assert.deepEqual(before.positional, ["repl", "1+1"]);
});

test("applyAdBlockArgs sets explicit flags and the GRAFT_AD_BLOCK=0 env opt-out", () => {
  const previous = process.env.GRAFT_AD_BLOCK;
  delete process.env.GRAFT_AD_BLOCK;
  try {
    const host = new DaemonHost();
    assert.equal(host.adBlock(), undefined, "default leaves the stored extension setting alone");
    applyAdBlockArgs(host, parseArgs(["repl", "--no-ad-block"]));
    assert.equal(host.adBlock(), false);
    applyAdBlockArgs(host, parseArgs(["repl", "--ad-block"]));
    assert.equal(host.adBlock(), true);

    process.env.GRAFT_AD_BLOCK = "0";
    const envHost = new DaemonHost();
    assert.equal(envHost.adBlock(), false);
    const flagHost = new DaemonHost();
    applyAdBlockArgs(flagHost, parseArgs(["repl", "--no-ad-block"]));
    assert.equal(flagHost.adBlock(), false);
  } finally {
    if (previous === undefined) delete process.env.GRAFT_AD_BLOCK;
    else process.env.GRAFT_AD_BLOCK = previous;
  }
});

test("settings include the adBlock switch with an on-by-default value", async () => {
  const { settingsCommand, settingsUsage } = await import("../dist/settings.js");
  assert.match(settingsUsage, /adBlock=true\|false/);
  const calls = [];
  const client = {
    async settingsResult(set) {
      calls.push(set);
      return {
        browsers: [
          {
            adBlock: set?.adBlock ?? true,
          },
        ],
      };
    },
  };
  const chunks = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await settingsCommand(client, ["set", "adBlock=false"]), 0);
    assert.deepEqual(calls.at(-1), { adBlock: false });
    assert.equal(JSON.parse(chunks.join("")).adBlock, false);
  } finally {
    process.stdout.write = original;
  }
});
