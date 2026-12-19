import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import {
  buildStampOf,
  EXTENSION_RELOAD_LINE,
  EXTENSION_SELF_RELOAD_LINE,
  findPnpm,
  needsExtensionReload,
  pnpmPreflightError,
  pollRunningExtensionBuild,
  pullFastForwardOnly,
  rebuildCheckout,
  runUpdateFlow,
  runUpdateVerifyFlow,
  shouldReexecVerify,
  spawnVerify,
  verifyDepth,
  verifyReexecPlan,
} from "../dist/update-flow.js";

const FOLDER = "/data/graft/extension";
const count = (text, needle) => text.split(needle).length - 1;

function deps(over = {}) {
  const calls = { rebuild: 0, doctor: 0, presented: [] };
  const lines = [];
  return {
    calls,
    lines,
    flow: {
      rebuild: async () => {
        calls.rebuild += 1;
        return 0;
      },
      doctor: async () => {
        calls.doctor += 1;
        return 0;
      },
      readStableBuild: async () => "build-new",
      readDaemonBuild: async () => "build-new",
      readRunningBuild: async () => "build-new",
      stableFolder: FOLDER,
      sleep: async () => undefined,
      presentExtension: async (folder) => {
        calls.presented.push(folder);
        return { copied: true };
      },
      write: (line) => lines.push(line),
      ...over,
    },
  };
}

test("matching builds: doctor runs, nothing is presented, update succeeds", async () => {
  const { calls, lines, flow } = deps();
  const code = await runUpdateFlow(flow);
  assert.equal(code, 0);
  assert.equal(calls.rebuild, 1);
  assert.equal(calls.doctor, 1);
  assert.deepEqual(calls.presented, []);
  // Running extension reports the daemon's build and the stable copy matches: nothing to reload.
  assert.doesNotMatch(lines.join("\n"), new RegExp(EXTENSION_RELOAD_LINE.replaceAll("/", "\\/")));
  assert.equal(count(lines.join("\n"), EXTENSION_SELF_RELOAD_LINE), 0);
});

test("reported older build: the self-reload line names the wait and fallback, update succeeds", async () => {
  const { calls, lines, flow } = deps({ readRunningBuild: async () => "build-old" });
  assert.equal(await runUpdateFlow(flow), 0, "a build-reporting worker reloads itself");
  assert.equal(calls.doctor, 1);
  assert.deepEqual(calls.presented, []);
  const text = lines.join("\n");
  assert.equal(count(text, EXTENSION_SELF_RELOAD_LINE), 1);
  assert.match(text, /reported a different build/);
  assert.match(text, /about 20 seconds/);
  assert.match(text, /within a minute, reload it at chrome:\/\/extensions/);
});

test("connected but reports no build: Reload instruction, presented, non-zero exit (the crossing state)", async () => {
  // The real crossing: an extension predating the build field reports none, so the daemon never
  // sends reload:true and it cannot reload itself, even though the files on disk are already new.
  const { calls, lines, flow } = deps({ readRunningBuild: async () => null });
  assert.equal(await runUpdateFlow(flow), 1);
  assert.deepEqual(calls.presented, [FOLDER]);
  assert.equal(calls.doctor, 1, "doctor still runs and its output is shown");
  const text = lines.join("\n");
  assert.equal(count(text, EXTENSION_RELOAD_LINE), 1);
  assert.equal(count(text, EXTENSION_SELF_RELOAD_LINE), 0);
  assert.match(text, /not finished until the extension is reloaded/);
});

test("mismatched builds: presents the folder, prints one Reload line, never claims success", async () => {
  const { calls, lines, flow } = deps({ readStableBuild: async () => "build-old" });
  const code = await runUpdateFlow(flow);
  assert.equal(code, 1, "an unreloaded extension is unfinished even when doctor passes");
  assert.deepEqual(calls.presented, [FOLDER], "chrome://extensions gets opened for the folder");
  assert.equal(calls.doctor, 1);
  const text = lines.join("\n");
  assert.match(text, new RegExp(FOLDER.replaceAll("/", "\\/")));
  assert.match(text, /clipboard/);
  assert.equal(count(text, EXTENSION_RELOAD_LINE), 1, "exactly one click-Reload instruction");
  assert.match(text, /not finished until the extension is reloaded/);
});

test("a self-reload reconnecting inside the wait stays silent: nothing presented, doctor verdict", async () => {
  let reads = 0;
  const { calls, lines, flow } = deps({
    readRunningBuild: async () => (++reads >= 3 ? "build-new" : "build-old"),
  });
  assert.equal(await runUpdateFlow(flow), 0);
  assert.deepEqual(calls.presented, [], "chrome://extensions never opens");
  const text = lines.join("\n");
  assert.equal(count(text, EXTENSION_SELF_RELOAD_LINE), 0, "no reload line when it landed");
  assert.equal(count(text, EXTENSION_RELOAD_LINE), 0);
});

test("waitForExtensionReconnect: immediate match never sleeps; timeout returns the last read", async () => {
  const { waitForExtensionReconnect } = await import("../dist/update-flow.js");
  const sleeps = [];
  const sleep = async (ms) => sleeps.push(ms);
  assert.equal(
    await waitForExtensionReconnect(async () => "build-new", "build-new", sleep),
    "build-new",
  );
  assert.deepEqual(sleeps, [], "already reconnected: no waiting");
  const values = ["build-old", null, "build-old"];
  assert.equal(
    await waitForExtensionReconnect(async () => values.shift(), "build-new", sleep, 500, 250),
    "build-old",
  );
  assert.deepEqual(sleeps, [250, 250]);
});

test("a missing stable build mismatches a daemon build that exists", async () => {
  assert.equal(needsExtensionReload(undefined, "build-new"), true);
  assert.equal(needsExtensionReload("build-new", "build-new"), false);
  assert.equal(needsExtensionReload(undefined, undefined), false);
  const { calls, flow } = deps({ readStableBuild: async () => undefined });
  assert.equal(await runUpdateFlow(flow), 1);
  assert.deepEqual(calls.presented, [FOLDER]);
});

test("a failed rebuild stops before restart and doctor", async () => {
  const { calls, lines, flow } = deps({ rebuild: async () => 1 });
  const code = await runUpdateFlow(flow);
  assert.equal(code, 1);
  assert.equal(calls.doctor, 0);
  assert.deepEqual(calls.presented, []);
  assert.match(lines.join("\n"), /daemon was not restarted/);
});

test("a throwing rebuild is a clean failure, not a stack trace with a restart", async () => {
  const { calls, lines, flow } = deps({
    rebuild: async () => {
      throw new Error("pnpm build failed");
    },
  });
  assert.equal(await runUpdateFlow(flow), 1);
  assert.equal(calls.doctor, 0);
  assert.match(lines.join("\n"), /Update failed \(pnpm build failed\)/);
});

test("doctor's verdict is the update's verdict when the builds match", async () => {
  const { flow } = deps({ doctor: async () => 1 });
  assert.equal(await runUpdateFlow(flow), 1);
});

test("a version crossing re-executes verification in the newly built flow, not this process", async () => {
  let reexecs = 0;
  const { calls, lines, flow } = deps({
    rebuild: async () => {
      calls.rebuild += 1;
      return { code: 0, crossed: true };
    },
    reexecVerify: async () => {
      reexecs += 1;
      lines.push("verified by the new build\n");
      return 0;
    },
  });
  assert.equal(await runUpdateFlow(flow), 0);
  assert.equal(reexecs, 1);
  assert.equal(calls.doctor, 0, "the parent must not verify with its own pre-pull code");
  assert.deepEqual(calls.presented, []);
});

test("the re-executed child's verdict is the update's verdict on a crossing", async () => {
  const { calls, flow } = deps({
    rebuild: async () => ({ code: 0, crossed: true }),
    reexecVerify: async () => 1,
  });
  assert.equal(await runUpdateFlow(flow), 1);
  assert.equal(calls.doctor, 0);
});

test("no crossing: verification stays in-process and the re-exec never fires", async () => {
  let reexecs = 0;
  const { calls, flow } = deps({
    rebuild: async () => {
      calls.rebuild += 1;
      return { code: 0, crossed: false };
    },
    reexecVerify: async () => {
      reexecs += 1;
      return 0;
    },
  });
  assert.equal(await runUpdateFlow(flow), 0);
  assert.equal(reexecs, 0);
  assert.equal(calls.doctor, 1);
});

test("recursion guard: at the depth cap a crossing verifies in-process instead of re-executing", async () => {
  assert.equal(verifyDepth({}), 0);
  assert.equal(verifyDepth({ GRAFT_UPDATE_VERIFY_DEPTH: "1" }), 1);
  assert.equal(verifyDepth({ GRAFT_UPDATE_VERIFY_DEPTH: "junk" }), 0);
  assert.equal(shouldReexecVerify(true, 0), true);
  assert.equal(shouldReexecVerify(true, 1), false);
  assert.equal(shouldReexecVerify(false, 0), false);
  const { calls, flow } = deps({
    rebuild: async () => ({ code: 0, crossed: true }),
    reexecVerify: async () => {
      throw new Error("must not re-execute past the cap");
    },
    verifyDepth: 1,
  });
  assert.equal(await runUpdateFlow(flow), 0);
  assert.equal(calls.doctor, 1);
});

test("the re-exec plan runs the built cli.js update with the depth bumped by one", () => {
  const plan = verifyReexecPlan("/repo", { PATH: "/usr/bin" });
  assert.deepEqual(plan.args, [join("/repo", "apps", "cli", "dist", "cli.js"), "update"]);
  assert.equal(plan.env.GRAFT_UPDATE_VERIFY_DEPTH, "1");
  const again = verifyReexecPlan("/repo", plan.env);
  assert.equal(again.env.GRAFT_UPDATE_VERIFY_DEPTH, "2");
});

test("spawnVerify returns a ran child's failure instead of falling back, and rethrows spawn errors", () => {
  const failed = new Error("exit 1");
  failed.status = 1;
  assert.equal(
    spawnVerify("/repo", {}, () => {
      throw failed;
    }),
    1,
  );
  assert.throws(
    () =>
      spawnVerify("/repo", {}, () => {
        throw new Error("spawn ENOENT");
      }),
    /spawn ENOENT/,
  );
  assert.equal(
    spawnVerify("/repo", {}, () => undefined),
    0,
  );
});

test("runUpdateVerifyFlow alone: doctor verdict, self-reload line, mismatch is unfinished", async () => {
  const ok = deps({ readRunningBuild: async () => "build-old" });
  assert.equal(await runUpdateVerifyFlow(ok.flow), 0);
  assert.equal(ok.calls.doctor, 1);
  assert.match(ok.lines.join("\n"), /reloads itself/);
  const bad = deps({
    doctor: async () => 1,
    readStableBuild: async () => "build-old",
  });
  assert.equal(await runUpdateVerifyFlow(bad.flow), 1);
  assert.deepEqual(bad.calls.presented, [FOLDER]);
});

test("pollRunningExtensionBuild waits out the heartbeat cadence, then settles unknown", async () => {
  const views = [{}, { extensionBuild: undefined }, { extensionBuild: "build-x" }];
  const sleeps = [];
  const found = await pollRunningExtensionBuild(
    async () => views.shift(),
    async (ms) => sleeps.push(ms),
    10_000,
    2_000,
  );
  assert.equal(found, "build-x");
  assert.deepEqual(sleeps, [2_000, 2_000]);
  const none = await pollRunningExtensionBuild(
    async () => ({ extensionBuild: null }),
    async () => {
      throw new Error("must not sleep once the state is known");
    },
  );
  assert.equal(none, null);
  const unknown = await pollRunningExtensionBuild(
    async () => ({}),
    async () => undefined,
    4_000,
    2_000,
  );
  assert.equal(unknown, undefined);
});

const pnpmProbe = (present, over = {}) => ({
  platform: "linux",
  env: { PATH: "/usr/bin" },
  homeDir: "/home/tester",
  exists: (path) => present.has(path),
  ...over,
});

test("findPnpm: absent from PATH but present at a known location is found", () => {
  const known = join("/home/tester", ".local", "bin", "pnpm");
  assert.equal(findPnpm(pnpmProbe(new Set([known]))), known);
  assert.equal(findPnpm(pnpmProbe(new Set(["/usr/bin/pnpm"]))), "/usr/bin/pnpm");
});

test("findPnpm: absent everywhere gives a clear error naming pnpm and corepack", () => {
  assert.equal(findPnpm(pnpmProbe(new Set())), undefined);
  const message = pnpmPreflightError(pnpmProbe(new Set()));
  assert.match(message, /pnpm was not found/);
  assert.match(message, /corepack/);
  assert.match(message, /before pulling anything/);
});

test("preflight first: with no pnpm anywhere the checkout is never pulled", () => {
  const gitCalls = [];
  const lines = [];
  const result = rebuildCheckout("/repo", {
    ...pnpmProbe(new Set()),
    runGit: (args) => {
      gitCalls.push(args.join(" "));
      return "";
    },
    runSetup: () => {
      throw new Error("setup must not run");
    },
    write: (line) => lines.push(line),
  });
  assert.deepEqual(result, { code: 1, crossed: false });
  assert.equal(
    gitCalls.some((call) => call.startsWith("pull")),
    false,
    "no checkout left pulled",
  );
  assert.match(lines.join("\n"), /pnpm was not found/);
});

test("rebuildCheckout reports a crossing only when HEAD actually moved", () => {
  const fake = (beforeSha, afterSha) => {
    let pulls = 0;
    return {
      runGit: (args) => {
        if (args[0] === "status") return "";
        if (args[0] === "pull") {
          pulls += 1;
          return "";
        }
        if (args[0] === "rev-parse") return pulls ? afterSha : beforeSha;
        return "";
      },
      runSetup: () => undefined,
      write: () => undefined,
    };
  };
  const reachable = { ...pnpmProbe(new Set(["/usr/bin/pnpm"])) };
  assert.deepEqual(rebuildCheckout("/repo", { ...reachable, ...fake("aaa", "bbb") }), {
    code: 0,
    crossed: true,
  });
  assert.deepEqual(rebuildCheckout("/repo", { ...reachable, ...fake("aaa", "aaa") }), {
    code: 0,
    crossed: false,
  });
});

test("a prebuilt npm install (no .git) is told the npm update, not git", () => {
  const root = mkdtempSync(join(tmpdir(), "graft-npm-update-"));
  try {
    const lines = [];
    const result = rebuildCheckout(root, { write: (line) => lines.push(line) });
    assert.deepEqual(result, { code: 1, crossed: false });
    assert.match(lines.join("\n"), /npm install -g @exomoon0\/graft@latest/);
    assert.match(lines.join("\n"), /graft setup --again/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pullFastForwardOnly refuses a dirty tree without pulling or discarding", () => {
  const seen = [];
  const result = pullFastForwardOnly((args) => {
    seen.push(args.join(" "));
    return " M apps/cli/src/x.ts";
  });
  assert.deepEqual(result, { ok: false, reason: "dirty" });
  assert.deepEqual(seen, ["status --porcelain"], "no pull was attempted on a dirty tree");
});

test("pullFastForwardOnly fast-forwards a clean tree and refuses a diverged one", () => {
  const clean = pullFastForwardOnly((args) => (args[0] === "status" ? "" : ""));
  assert.deepEqual(clean, { ok: true });
  const diverged = pullFastForwardOnly((args) => {
    if (args[0] === "pull") throw new Error("not possible to fast-forward");
    return "";
  });
  assert.deepEqual(diverged, { ok: false, reason: "pull" });
  const noGit = pullFastForwardOnly(() => {
    throw new Error("spawn git ENOENT");
  });
  assert.deepEqual(noGit, { ok: false, reason: "git" });
});

test("buildStampOf reads the build field, falls back to trimmed text, ignores empty", () => {
  assert.equal(buildStampOf('{\n  "graft": "abc",\n  "build": "stamp-1"\n}\n'), "stamp-1");
  assert.equal(buildStampOf("  stamp-2\n"), "stamp-2");
  assert.equal(buildStampOf(""), undefined);
  assert.equal(buildStampOf(undefined), undefined);
});
