// Clean-install smoke for the prebuilt @exomoon0/graft tarball. This is the maintainer check
// behind `pnpm smoke:npm`: stage the package, `npm pack` it, install the tarball into a
// throwaway global prefix with a temporary HOME, then prove the installed command answers
// and the installed setup script registers the native host and extension into the temp
// home. Login-service setup is disabled, and browser, clipboard and service commands are
// stubbed to fail fast; the smoke must not change the live browser or daemon.
//
//   node scripts/clean-install-smoke.mjs              stage + pack + install + verify
//   node scripts/clean-install-smoke.mjs --skip-pack  reuse the dist-npm staging as-is
//   node scripts/clean-install-smoke.mjs --keep       keep the temp dir for inspection
//
// Needs network for the tarball's real npm dependencies (ws, pdf-lib, better-sqlite3,
// @modelcontextprotocol/client). Windows verifies version/help only: compiling the native
// host exe there is setup's job on a real install, not this smoke's.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appRoot, dataDirectory } from "../apps/native-host/node/paths.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = new Set(process.argv.slice(2));
const windows = process.platform === "win32";
const npm = windows ? "npm.cmd" : "npm";

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${commandArgs.join(" ")} failed (${result.status})\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

function check(label, ok, detail = "") {
  process.stdout.write(`${ok ? "ok" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}\n`);
  if (!ok) throw new Error(`smoke check failed: ${label}`);
}

function assertTarball(tarball) {
  const listing = run("tar", ["-tzf", tarball]);
  check("tarball has the bundled CLI", listing.includes("package/apps/cli/dist/cli.js"));
  check("tarball has the daemon bundle", listing.includes("package/apps/daemon/dist/main.js"));
  check("tarball has the extension", listing.includes("native-dist/manifest.json"));
  check("tarball has setup.mjs", listing.includes("package/scripts/setup.mjs"));
  check("tarball carries no node_modules", !listing.includes("/node_modules/"));
  const size = statSync(tarball).size;
  check("tarball size reported", size > 0, `${(size / 1e6).toFixed(1)} MB`);
  return size;
}

function packTarball(temp) {
  const folder = join(temp, "pack");
  mkdirSync(folder, { recursive: true });
  const out = run(npm, ["pack", "--json", "--pack-destination", folder, join(root, "dist-npm")], {
    cwd: root,
  });
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return join(folder, parsed[0].filename.split("/").pop());
}

function graftBinary(prefix) {
  return windows ? join(prefix, "graft.cmd") : join(prefix, "bin", "graft");
}

function checkInstalledCommand(prefix) {
  const graft = graftBinary(prefix);
  check("installed graft binary exists", existsSync(graft), graft);
  const version = run(graft, ["--version"]);
  check("--version answers", /^graft \d+\.\d+\.\d+/m.test(version), version.trim());
  const help = run(graft, ["--help"]);
  check("--help answers", help.includes("graft <command>"));
  const doctorHelp = run(graft, ["doctor", "--help"]);
  check("doctor --help answers", /doctor/i.test(doctorHelp));
  return graft;
}

/** Fail-fast stubs so setup's service/browser steps can never touch the real machine. */
function stubBinaries(folder) {
  mkdirSync(folder, { recursive: true });
  const names = [
    "systemctl",
    "loginctl",
    "launchctl",
    "open",
    "pbcopy",
    "xclip",
    "xsel",
    "wl-copy",
    "google-chrome",
    "google-chrome-stable",
    "google-chrome-unstable",
    "chromium",
    "chromium-browser",
    "brave",
    "brave-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
  ];
  for (const name of names) {
    const path = join(folder, name);
    writeFileSync(path, "#!/bin/sh\nexit 1\n");
    chmodSync(path, 0o755);
  }
  return folder;
}

function tempEnv(temp) {
  const home = join(temp, "home");
  const fakeBin = stubBinaries(join(temp, "fakebin"));
  const runtime = join(temp, "runtime");
  mkdirSync(runtime, { recursive: true });
  chmodSync(runtime, 0o700);
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_RUNTIME_DIR: runtime,
    GRAFT_RUNTIME_DIR: runtime,
    GRAFT_DATA_DIR: join(home, "graft-data"),
    GRAFT_INSTALL_SKIP_SERVICE: "1",
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
  };
}

function checkSetupArtifacts(env) {
  const location = { env, home: env.HOME };
  const config = join(appRoot(location), "host-config.json");
  check("native host config written", existsSync(config), config);
  check(
    "stable extension copied",
    existsSync(join(dataDirectory(location), "extension", "manifest.json")),
  );
  const messaging =
    process.platform === "darwin"
      ? join(env.HOME, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts")
      : join(env.XDG_CONFIG_HOME, "google-chrome", "NativeMessagingHosts");
  check(
    "native messaging manifest written",
    existsSync(join(messaging, "com.graft.native_host.json")),
  );
}

function runSetupSmoke(prefix, temp) {
  const packageRoot = windows
    ? join(prefix, "node_modules", "@exomoon0", "graft")
    : join(prefix, "lib", "node_modules", "@exomoon0", "graft");
  check("installed package layout found", existsSync(join(packageRoot, "scripts", "setup.mjs")));
  if (windows) {
    process.stdout.write("skip installed setup on Windows (exe compile is a real-setup step)\n");
    return;
  }
  const env = tempEnv(temp);
  run(process.execPath, [join(packageRoot, "scripts", "setup.mjs"), "--no-wait", "--no-agents"], {
    cwd: packageRoot,
    env,
    timeout: 180_000,
  });
  checkSetupArtifacts(env);
}

async function main() {
  const temp = mkdtempSync(join(tmpdir(), "graft-npm-smoke-"));
  const keep = args.has("--keep");
  try {
    if (!args.has("--skip-pack"))
      run(process.execPath, [join(root, "scripts", "pack-npm.mjs")], { cwd: root });
    const tarball = packTarball(temp);
    assertTarball(tarball);
    const prefix = join(temp, "prefix");
    run(npm, ["install", "-g", "--prefix", prefix, tarball], { cwd: temp, timeout: 600_000 });
    checkInstalledCommand(prefix);
    runSetupSmoke(prefix, temp);
    process.stdout.write(`clean-install smoke passed (temp: ${temp})\n`);
  } finally {
    if (!keep) rmSync(temp, { recursive: true, force: true });
    else process.stdout.write(`kept temp dir: ${temp}\n`);
  }
}

await main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
