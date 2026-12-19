#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appRoot, dataDirectory, hostPaths } from "../node/paths.mjs";
import { stopSupervisor } from "../node/host.mjs";
import { copyToStableFolder, nativeDist, stableFolder } from "./extension-folder.mjs";
import { describeBootstrapFailure } from "./launch-agent.mjs";
import { launchAgent, systemdUnit } from "./service-files.mjs";

// Installs the Mac/Linux half of Graft: the Node native host wrapper, its Chrome manifests, the
// host configuration and the login service that keeps one daemon supervisor running.

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const hostEntry = join(repoRoot, "apps", "native-host", "node", "native-host.mjs");
const daemonEntry = join(repoRoot, "apps", "daemon", "dist", "main.js");
const extensionManifest = join(nativeDist, "manifest.json");
const EXTENSION_ID = "npcdopokfkpfmepknhoecppgdgmkmihh";
const EXTENSION_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA89DgbMVu50oH2AAiN0vILGKRKc2ePGR9r1W92yDIiVq9n1rxtqxQZSLsxPKuymvi3wB9hpo0h9vJ3++teaw8fqBllliSeELEAUmPNhauLcvlKe1nhkbgRf2wXilCUVI+zumNinkqw5h85rew1FI894ev8M9wWzSHm90eL9WILlWTrjhdaNTpMs2w9sF8GrsKj+sX1anF9/iUfZ9hbracUa47Z2b4KiviZp5SlF6o+0SwFHbeOVM0Aq2nHMFujmfaOcW7TkxDdPXBns2uRY1CTmRIyi3B1pONLQd8ERteRbOlj2BM9AYIrnGyJScaKAu7OUht0gI4C/NlEhdQruxTfQIDAQAB";

const say = (line) => process.stdout.write(line + "\n");

if (process.platform === "win32") {
  say("Windows uses scripts/setup-core.ps1 and the C# host.");
  process.exit(1);
}

const root = appRoot();
const data = dataDirectory();
const node = realpathSync(process.execPath);
const launcher = join(root, "graft-native-host");

checkBuild();
await stopExisting();
mkdirSync(root, { recursive: true, mode: 0o700 });
mkdirSync(data, { recursive: true, mode: 0o700 });
writeLauncher();
writeJson(join(root, "host-config.json"), {
  extensionId: EXTENSION_ID,
  nodeExecutable: node,
  daemonEntrypoint: daemonEntry,
  dataDirectory: data,
});
writeManifests();
// Chrome loads the extension from the stable folder in Graft's data dir, not from the repo's
// native-dist. Copy the new build there on every install: writing native-dist alone leaves
// the loaded folder on the old build while the daemon runs the new one, and the extension's
// self-reload then fires for a build it can never reach (see self-reload.ts).
const extension = stableFolder();
const copiedExtension = existsSync(extensionManifest);
if (copiedExtension) copyToStableFolder(nativeDist, extension);
const service = await installService();
say(`Registered com.graft.native_host for chrome-extension://${EXTENSION_ID}/`);
say(`Browser extension: ${copiedExtension ? extension : dirname(extensionManifest)}`);
say(`Daemon data: ${data}`);
if (service) say(`Service: ${servicePath()}`);

function checkBuild() {
  if (!existsSync(hostEntry) || !existsSync(daemonEntry))
    throw new Error(
      "Graft is not built in this folder. From a clone run `pnpm build` first; from the " +
        "prebuilt npm package reinstall with `npm install -g @exomoon0/graft@latest`.",
    );
  if (existsSync(extensionManifest)) {
    const manifest = JSON.parse(readFileSync(extensionManifest, "utf8"));
    if (manifest.key !== EXTENSION_KEY)
      throw new Error("The native extension key does not match the installed host origin.");
  }
}

async function stopExisting() {
  if (process.platform === "linux") {
    try {
      execFileSync("systemctl", ["--user", "stop", "graft-daemon.service"], {
        stdio: "ignore",
      });
    } catch {
      // The unit is not installed or not running; a manual supervisor may be.
    }
  }
  if (!existsSync(launcher)) return;
  const code = await stopSupervisor();
  if (code !== 0) return;
  for (let waited = 0; waited < 10_000; waited += 100) {
    if (!existsSync(hostPaths().socket)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
}

function writeLauncher() {
  const script = `#!/bin/sh\nexec "${node.replaceAll('"', '\\"')}" "${hostEntry.replaceAll('"', '\\"')}" "$@"\n`;
  writeFileSync(launcher, script, { mode: 0o755 });
  chmodSync(launcher, 0o755);
}

function writeManifests() {
  const manifest = {
    name: "com.graft.native_host",
    description: "Graft native messaging host",
    path: launcher,
    type: "stdio",
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };
  for (const folder of nativeMessagingFolders()) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeJson(join(folder, "com.graft.native_host.json"), manifest);
  }
}

function nativeMessagingFolders() {
  const home = homedir();
  if (process.platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return ["Google/Chrome", "Google/Chrome for Testing", "Chromium"].map((product) =>
      join(support, product, "NativeMessagingHosts"),
    );
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return ["google-chrome", "google-chrome-for-testing", "chromium"].map((product) =>
    join(config, product, "NativeMessagingHosts"),
  );
}

/** Installs the login service, and says so when this machine has none to install into. */
async function installService() {
  if (process.env.GRAFT_INSTALL_SKIP_SERVICE === "1") {
    say(
      "Skipping the login service because GRAFT_INSTALL_SKIP_SERVICE=1 (host supervisor owns the daemon).",
    );
    return false;
  }
  if (process.platform === "darwin") {
    await installLaunchAgent();
    return true;
  }
  // Containers and some WSL images have no systemd; a clean install must still finish there.
  if (!systemdAvailable()) {
    say("No systemd here, so Graft did not install a background service.");
    say(`Start the daemon yourself, in the foreground: ${node} ${daemonEntry} --daemon-supervisor`);
    return false;
  }
  installSystemdUserService();
  return true;
}

function systemdAvailable() {
  try {
    execFileSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function installSystemdUserService() {
  const path = servicePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, systemdUnit({ node, hostEntry }));
  run("systemctl", ["--user", "daemon-reload"]);
  try {
    run("systemctl", ["--user", "reset-failed", "graft-daemon.service"]);
  } catch {
    // No failed unit to reset.
  }
  run("systemctl", ["--user", "enable", "--now", "graft-daemon.service"]);
  run("systemctl", ["--user", "restart", "graft-daemon.service"]);
  enableLinger();
}

function enableLinger() {
  const user = userInfo().username;
  try {
    const state = execFileSync("loginctl", ["show-user", user, "-p", "Linger", "--value"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (state === "yes") return;
  } catch {
    // No logind here; the service still starts with the user's session.
  }
  try {
    execFileSync("sudo", ["-n", "loginctl", "enable-linger", user], { stdio: "ignore" });
    say(`Enabled lingering for ${user}, so Graft runs without a login session.`);
  } catch {
    say(`Run this once so Graft runs before you log in: sudo loginctl enable-linger ${user}`);
  }
}

const LAUNCH_LABEL = "com.graft.daemon";

function launchAgentLoaded(uid) {
  try {
    execFileSync("launchctl", ["print", `gui/${uid}/${LAUNCH_LABEL}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the plist, boots the old job out, waits for launchd to actually unload it, then
 * bootstraps the new one. The ordering is unchanged (plist first, so bootstrap loads the new
 * definition); the wait is new: bootstrapping while the old job is still unloading is what
 * surfaced as launchctl's bare "Bootstrap failed: 5: Input/output error" and the load -w
 * fallback that restarted the supervisor twice. A failure is now logged with its meaning
 * (describeBootstrapFailure) before the load -w fallback.
 */
async function installLaunchAgent() {
  const path = servicePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, launchAgent({ node, hostEntry, root }));
  const uid = process.getuid();
  try {
    execFileSync("launchctl", ["bootout", `gui/${uid}/${LAUNCH_LABEL}`], { stdio: "ignore" });
  } catch {
    // Not loaded yet.
  }
  for (let waited = 0; waited < 5_000 && launchAgentLoaded(uid); waited += 200)
    await new Promise((done) => setTimeout(done, 200));
  try {
    execFileSync("launchctl", ["bootstrap", `gui/${uid}`, path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    say(describeBootstrapFailure(error));
    if (!launchAgentLoaded(uid)) run("launchctl", ["load", "-w", path]);
  }
}

function servicePath() {
  if (process.platform === "darwin")
    return join(homedir(), "Library", "LaunchAgents", "com.graft.daemon.plist");
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "systemd", "user", "graft-daemon.service");
}

function writeJson(path, value) {
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

function run(command, args) {
  execFileSync(command, args, { stdio: "inherit" });
}
