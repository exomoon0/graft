import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import { liveDoctorIo } from "../dist/doctor-io.js";
import { runDoctor } from "../dist/doctor.js";

const posix = process.platform !== "win32";
const modeOf = (path) => lstatSync(path).mode & 0o777;

function captureStdout() {
  let written = "";
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    written += String(chunk);
    return true;
  };
  return { text: () => written, restore: () => (process.stdout.write = write) };
}

const healthyFacts = () => ({
  daemon: {
    ok: true,
    extension: true,
    engine: true,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
  },
  chromeCommandLines: [],
  modelSignedIn: true,
  loginTask: true,
  dirs: [{ name: "Graft", path: "x", writable: true }],
});

test("doctor --fix applies repairs, re-checks, and reports them in text and json", async () => {
  const calls = [];
  let repaired = false;
  const io = {
    ...healthyFactsIo(),
    fixDataDirs: async (options) => {
      calls.push(options);
      repaired = true;
      return [
        {
          name: "Graft",
          action: "tighten-dir",
          detail: "tighten to 700",
          applied: options.dryRun !== true,
          ...(options.dryRun ? { skipped: "dry run" } : {}),
        },
      ];
    },
  };
  function healthyFactsIo() {
    return {
      daemon: async () => healthyFacts().daemon,
      chromeCommandLines: async () => [],
      modelSignedIn: async () => true,
      loginTask: async () => true,
      dataDirs: async () =>
        repaired
          ? [{ name: "Graft", path: "x", writable: true }]
          : [{ name: "Graft", path: "x", writable: false }],
    };
  }
  const seen = captureStdout();
  try {
    assert.equal(
      await runDoctor(false, io, false, { fix: true }),
      0,
      "re-check passes after repair",
    );
  } finally {
    seen.restore();
  }
  assert.deepEqual(calls, [{ dryRun: false }]);
  assert.match(seen.text(), /fix +Graft tighten-dir: tighten to 700 \[fixed\]/);
  assert.match(seen.text(), /data +ok +Data folders are writable\./);

  const seenJson = captureStdout();
  try {
    await runDoctor(true, io, false, { fix: true });
  } finally {
    seenJson.restore();
  }
  const parsed = JSON.parse(seenJson.text());
  assert.equal(parsed.fixes.length, 1);
  assert.equal(parsed.fixes[0].applied, true);
});

test("doctor --fix --dry-run changes nothing and does not re-check", async () => {
  let dataReads = 0;
  const io = {
    daemon: async () => healthyFacts().daemon,
    chromeCommandLines: async () => [],
    modelSignedIn: async () => true,
    loginTask: async () => true,
    dataDirs: async () => {
      dataReads += 1;
      return [{ name: "Graft", path: "x", writable: false }];
    },
    fixDataDirs: async (options) => {
      assert.equal(options.dryRun, true);
      return [
        {
          name: "Graft",
          action: "tighten-dir",
          detail: "would tighten",
          applied: false,
          skipped: "dry run",
        },
      ];
    },
  };
  const seen = captureStdout();
  try {
    assert.equal(await runDoctor(false, io, false, { fix: true, dryRun: true }), 1);
  } finally {
    seen.restore();
  }
  assert.equal(dataReads, 1, "a dry run never re-reads facts");
  assert.match(seen.text(), /\[skipped \(dry run\)\]/);
});

test("doctor --fix without a fixer reports the skip instead of pretending", async () => {
  const io = {
    daemon: async () => healthyFacts().daemon,
    chromeCommandLines: async () => [],
    modelSignedIn: async () => true,
    loginTask: async () => true,
    dataDirs: async () => [{ name: "Graft", path: "x", writable: true }],
  };
  const seen = captureStdout();
  try {
    await runDoctor(false, io, false, { fix: true });
  } finally {
    seen.restore();
  }
  assert.match(seen.text(), /fix +doctor fix:/);
  assert.match(seen.text(), /no fixer/);
});

test(
  "live --fix tightens dirs and the owner key, clears probes, and is idempotent",
  { skip: !posix },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "graft-doctor-fix-"));
    const data = join(root, "data");
    const browserkit = join(root, "browserkit");
    const siteToApi = join(root, "site-to-api");
    const saved = { ...process.env };
    process.env.GRAFT_DATA_DIR = data;
    process.env.BROWSERKIT_HOME = browserkit;
    process.env.SITE_TO_API_HOME = siteToApi;
    try {
      mkdirSync(data, { recursive: true });
      chmodSync(data, 0o755);
      const key = `${"b".repeat(64)}\n`;
      writeFileSync(join(data, "owner-key"), key, { mode: 0o644 });
      chmodSync(join(data, "owner-key"), 0o644);
      writeFileSync(join(data, ".graft-doctor-123-456"), "ok");
      const io = liveDoctorIo({});
      const dry = await io.fixDataDirs({ dryRun: true });
      assert.ok(dry.some((fix) => fix.skipped === "dry run"));
      assert.equal(modeOf(data), 0o755, "dry run changed nothing");
      assert.ok(existsSync(join(data, ".graft-doctor-123-456")));

      const applied = await io.fixDataDirs({});
      assert.ok(applied.some((fix) => fix.applied && fix.action === "tighten-dir"));
      assert.ok(applied.some((fix) => fix.applied && fix.action === "tighten-owner-key"));
      assert.ok(applied.some((fix) => fix.applied && fix.action === "remove-stale-probes"));
      assert.equal(modeOf(data), 0o700);
      assert.equal(modeOf(join(data, "owner-key")), 0o600);
      assert.equal(
        readFileSync(join(data, "owner-key"), "utf8"),
        key,
        "the key value never changes",
      );
      assert.equal(existsSync(join(data, ".graft-doctor-123-456")), false);
      assert.equal(modeOf(browserkit), 0o700, "the other data dir was created tight");

      const again = await io.fixDataDirs({});
      assert.ok(
        again.every((fix) => !fix.applied),
        "a second --fix is a no-op",
      );
    } finally {
      process.env = saved;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
