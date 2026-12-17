// Remote-host packaging checks: architecture detection, template placeholders, shell syntax,
// non-root/sandboxed Chrome defaults, persistent per-profile data, loopback-only viewer, and no
// machine-specific home paths in scripts or docs. Pure node; never starts Xvfb or a browser.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const hostDir = join(root, "scripts", "remote-host");
const read = (path) => readFileSync(path, "utf8");
const doc = read(join(root, "docs", "remote-host.md"));

function shell(script, args = [], env = {}) {
  return spawnSync("/bin/sh", [script, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
}

test("detect-arch maps x86_64/amd64 to amd64, aarch64/arm64 to arm64 and fails clearly otherwise", () => {
  const script = join(hostDir, "detect-arch.sh");
  for (const machine of ["x86_64", "amd64", "x64"]) {
    const result = shell(script, [], { GRAFT_UNAME_M: machine });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "amd64", machine);
  }
  for (const machine of ["aarch64", "arm64", "armv8l", "armv9b"]) {
    const result = shell(script, [], { GRAFT_UNAME_M: machine });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "arm64", machine);
  }
  for (const machine of ["riscv64", "mips", ""]) {
    const result = shell(script, [], { GRAFT_UNAME_M: machine || "unknown-cpu" });
    assert.notEqual(result.status, 0, machine);
    assert.match(result.stderr, /Unsupported CPU architecture/);
  }
});

test("remote-host shell scripts parse cleanly under POSIX sh", () => {
  const scripts = readdirSync(hostDir).filter((name) => name.endsWith(".sh"));
  assert.ok(scripts.length >= 3);
  for (const name of scripts) {
    const result = spawnSync("/bin/sh", ["-n", join(hostDir, name)], { encoding: "utf8" });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test("systemd template placeholders are all documented in the installer and security flags stay on", () => {
  const template = read(join(hostDir, "graft-remote-host.service.in"));
  const installer = read(join(hostDir, "install-systemd.sh"));
  const placeholders = [...template.matchAll(/@[A-Z_]+@/g)].map((match) => match[0]);
  assert.ok(placeholders.length >= 8);
  for (const placeholder of new Set(placeholders))
    assert.ok(installer.includes(placeholder), `installer replaces ${placeholder}`);
  for (const required of [
    "User=@GRAFT_USER@",
    "Group=@GRAFT_GROUP@",
    "Restart=always",
    "RestartSec=",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "EnvironmentFile=-",
    "ExecStart=@GRAFT_ROOT@/scripts/remote-host/run-host.sh",
  ])
    assert.ok(template.includes(required), `unit has ${required}`);
  assert.ok(!/User=root/.test(template));
  assert.match(installer, /chmod 600 "\$ENV_FILE"/);
  assert.match(installer, /randomBytes\(32\)/);
  assert.match(installer, /if grep -q '@\[A-Z_\]\[A-Z_\]\*@'/);
});

test("run-host keeps Chrome sandboxed, non-root, private and single-writer", () => {
  const script = read(join(hostDir, "run-host.sh"));
  for (const required of [
    'if [ "$(id -u)" -eq 0 ]',
    "Refusing to run as root",
    '--user-data-dir="$CHROME_PROFILE"',
    '--load-extension="$EXTENSION_DIR"',
    "--disable-extensions-except",
    "--remote-debugging",
    "GRAFT_PROFILE_ROOT",
    "remote-host.lock",
    "GRAFT_INSTALL_SKIP_SERVICE=1",
    '-auth "$XAUTHORITY" -nolisten tcp',
    "check_disk",
    "GRAFT_MIN_FREE_MB",
    "doctor --json",
    "restart_chrome",
    "terminate_pid",
    "daemon-supervisor",
  ])
    assert.ok(script.includes(required), `run-host.sh has ${required}`);
  assert.ok(!script.includes("--no-sandbox"), "run-host.sh must not default to --no-sandbox");
  assert.ok(!/--remote-debugging-port\s*=\s*\d/.test(script), "no debugging port is launched");
  assert.match(script, /Refusing --remote-debugging/);
  assert.match(script, /Refusing --user-data-dir/);
  assert.match(script, /GRAFT_CHROME_EXTRA_FLAGS/);
  assert.match(script, /trap cleanup TERM INT HUP EXIT/);
  assert.match(script, /chmod 700 "\$DATA_DIR" "\$PROFILE_ROOT" "\$CHROME_PROFILE"/);
  assert.match(script, /"\$SCRIPT_DIR\/detect-arch\.sh"/);
});

test("run-host refuses root, bad profile names and debugging flags before starting anything", () => {
  const script = join(hostDir, "run-host.sh");
  const bin = mkdtempSync(join(tmpdir(), "graft-remote-host-bin-"));
  try {
    writeFileSync(join(bin, "id"), "#!/bin/sh\necho 0\n");
    chmodSync(join(bin, "id"), 0o755);
    const asRoot = shell(script, [], { PATH: `${bin}:${process.env.PATH}` });
    assert.notEqual(asRoot.status, 0);
    assert.match(asRoot.stderr, /Refusing to run as root/);

    const badProfile = shell(script, [], { GRAFT_PROFILE: "bad/name" });
    assert.notEqual(badProfile.status, 0);
    assert.match(badProfile.stderr, /GRAFT_PROFILE must be a short name/);

    for (const flags of ["--remote-debugging-port=9222", "--user-data-dir=/tmp/other"]) {
      const rejected = shell(script, [], { GRAFT_CHROME_EXTRA_FLAGS: flags });
      assert.notEqual(rejected.status, 0, flags);
      assert.match(rejected.stderr, /Refusing --(remote-debugging|user-data-dir)/, flags);
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("Docker packaging is arch-aware, non-root, sandboxed and has a doctor health check", () => {
  const dockerfile = read(join(hostDir, "Dockerfile"));
  const compose = read(join(hostDir, "docker-compose.yml"));
  assert.match(dockerfile, /ARG TARGETARCH/);
  assert.match(dockerfile, /amd64\|arm64/);
  assert.match(dockerfile, /google-chrome-stable_current_\$\{ARCH\}\.deb/);
  assert.match(dockerfile, /Debian Chromium fallback|chromium/);
  assert.match(dockerfile, /GRAFT_CHROME_DEB_URL/);
  assert.match(dockerfile, /useradd .*graft/);
  assert.match(dockerfile, /^USER graft$/m);
  assert.match(
    dockerfile,
    /COPY scripts\/remote-host\/run-host\.sh \/usr\/local\/bin\/graft-remote-host/,
  );
  assert.ok(!/^\s*RUN.*--no-sandbox/m.test(dockerfile));
  assert.ok(!/^USER root$/m.test(dockerfile));
  assert.ok(!/EXPOSE\s+(9222|9229)/.test(dockerfile));
  assert.match(compose, /dockerfile: scripts\/remote-host\/Dockerfile/);
  assert.match(compose, /restart: unless-stopped/);
  assert.match(compose, /init: true/);
  assert.match(compose, /stop_grace_period: 30s/);
  assert.match(compose, /GRAFT_REMOTE_SESSION_SECRET:\s*"\$\{GRAFT_REMOTE_SESSION_SECRET:\?/);
  assert.match(compose, /healthcheck:/);
  assert.match(compose, /"graft", "doctor", "--json"/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /GRAFT_DATA_DIR: \/home\/graft\/\.local\/share\/graft\/data/);
  assert.ok(!/\bports:/.test(compose), "the host exposes no public port by default");
  assert.ok(!/privileged:\s*true/.test(compose));
  assert.ok(!/GRAFT_CHROME_EXTRA_FLAGS.*--no-sandbox/.test(compose));
});

test("env example and docs use portable placeholders and no machine-specific home paths", () => {
  const files = [
    ...readdirSync(hostDir).map((name) => join(hostDir, name)),
    join(root, "docs", "remote-host.md"),
  ];
  const machineHome = ["", "home", "dev"].join("/");
  const macHome = ["", "Users", ""].join("/");
  for (const path of files) {
    const text = read(path);
    assert.ok(!text.includes(machineHome), `${path} has a machine-specific home path`);
    assert.ok(!text.includes(macHome), `${path} has a macOS home path`);
  }
  const example = read(join(hostDir, "remote-host.env.example"));
  for (const variable of [
    "GRAFT_DATA_DIR",
    "GRAFT_PROFILE",
    "GRAFT_REMOTE_SESSION_SECRET",
    "GRAFT_REMOTE_VIEW_SERVER",
    "GRAFT_REMOTE_VIEW_BASE_URL",
    "GRAFT_PUBLIC_URL",
    "GRAFT_ALLOWED_HOSTS",
    "GRAFT_TRUSTED_PROXIES",
    "GRAFT_HANDOFF_NOTIFY",
    "GRAFT_CHROME_BIN",
    "GRAFT_MIN_FREE_MB",
  ])
    assert.ok(example.includes(variable), `env example documents ${variable}`);
  assert.match(example, /# GRAFT_REMOTE_SESSION_SECRET=replace-with-a-long-random-secret/);
  assert.match(example, /allowedSites/);
  assert.match(example, /quietHours/);
  for (const phrase of [
    "graft tab send --to <remote>",
    "graft remote add",
    "scripts/remote-host/install-systemd.sh",
    "docker compose up -d --build",
    "detect-arch.sh",
    "Oracle ARM64",
    "graft doctor --json",
    "quietHours",
    "POST",
    "GRAFT_TRUSTED_PROXIES",
    "remote-inbox/",
  ])
    assert.ok(doc.includes(phrase), `docs/remote-host.md documents ${phrase}`);
});

test("Docker ignore rules keep secrets and local state out of the build context", () => {
  const ignore = read(join(root, ".dockerignore"));
  for (const line of [
    ".git",
    "node_modules",
    "**/dist",
    ".env",
    "*.sqlite",
    "core-connection.json",
  ])
    assert.ok(ignore.includes(line), `.dockerignore excludes ${line}`);
  assert.ok(existsSync(join(hostDir, "run-host.sh")));
});
