import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStampOf,
  EXTENSION_RELOAD_LINE,
  needsExtensionReload,
  pullFastForwardOnly,
  runUpdateFlow,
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
      stableFolder: FOLDER,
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
  assert.doesNotMatch(lines.join("\n"), /Reload/);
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
