import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  chromeUserDataRoots,
  discoverChromeBrowsers,
  listChromeProfiles,
  resolveChromeProfile,
} from "../dist/cookie-discovery.js";
import {
  cookieHostMatches,
  expandCookieDomains,
  normalizeCookieDomain,
} from "../dist/cookie-domain.js";
import { parseArgs } from "browserkit/dist/args.js";
import { syncChromeCookies } from "../dist/cookie-sync.js";
import { formatCookieSyncReport } from "../dist/cookies-cmd.js";
import { graftCommands } from "../dist/commands.js";
import { ProfileManager } from "../dist/profile-manager.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const COOKIE_COLUMNS = [
  "creation_utc",
  "host_key",
  "top_frame_site_key",
  "name",
  "value",
  "encrypted_value",
  "path",
  "expires_utc",
  "is_secure",
  "is_httponly",
  "last_access_utc",
  "has_expires",
  "is_persistent",
  "priority",
  "samesite",
  "source_scheme",
  "source_port",
  "last_update_utc",
  "source_type",
  "has_cross_site_ancestor",
];

const COOKIE_SCHEMA = `
CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
INSERT INTO meta(key, value) VALUES('version', '24');
INSERT INTO meta(key, value) VALUES('last_compatible_version', '24');
CREATE TABLE cookies(
  creation_utc INTEGER NOT NULL,
  host_key TEXT NOT NULL,
  top_frame_site_key TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  encrypted_value BLOB NOT NULL,
  path TEXT NOT NULL,
  expires_utc INTEGER NOT NULL,
  is_secure INTEGER NOT NULL,
  is_httponly INTEGER NOT NULL,
  last_access_utc INTEGER NOT NULL,
  has_expires INTEGER NOT NULL,
  is_persistent INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  samesite INTEGER NOT NULL,
  source_scheme INTEGER NOT NULL,
  source_port INTEGER NOT NULL,
  last_update_utc INTEGER NOT NULL,
  source_type INTEGER NOT NULL,
  has_cross_site_ancestor INTEGER NOT NULL
);
CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, name, path);
`;

function cookieRow(overrides) {
  return {
    creation_utc: 13350000000000000n,
    host_key: "example.com",
    top_frame_site_key: "",
    name: "sid",
    value: "",
    encrypted_value: new Uint8Array([1, 2, 3, 4]),
    path: "/",
    expires_utc: 13400000000000000n,
    is_secure: 1,
    is_httponly: 1,
    last_access_utc: 13350000000000000n,
    has_expires: 1,
    is_persistent: 1,
    priority: 1,
    samesite: 2,
    source_scheme: 2,
    source_port: 443,
    last_update_utc: 13350000000000000n,
    source_type: 0,
    has_cross_site_ancestor: 0,
    ...overrides,
  };
}

function openCookieDb(path, rows = [], options = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  if (options.wal) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA wal_autocheckpoint = 0");
  }
  db.exec(COOKIE_SCHEMA);
  const placeholders = COOKIE_COLUMNS.map(() => "?").join(", ");
  const insert = db.prepare(
    `INSERT INTO cookies (${COOKIE_COLUMNS.join(", ")}) VALUES (${placeholders})`,
  );
  for (const row of rows) insert.run(...COOKIE_COLUMNS.map((column) => row[column]));
  if (!options.keepOpen) db.close();
  return db;
}

function readCookieRows(path) {
  const db = new Database(path, { readonly: true });
  db.defaultSafeIntegers(true);
  try {
    return db
      .prepare("SELECT * FROM cookies")
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function envForFixture(dir) {
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  if (process.platform === "win32") env.LOCALAPPDATA = join(dir, "AppData", "Local");
  else env.XDG_CONFIG_HOME = join(dir, ".config");
  return env;
}

function chromeRootFor(env, home) {
  const root = chromeUserDataRoots(process.platform, env, home).find(
    (item) => item.id === "chrome",
  );
  assert.ok(root, "chrome root is defined for every platform");
  return root.userDataDir;
}

async function fixture(t, rows = []) {
  const dir = await mkdtemp(join(tmpdir(), "graft-cookie-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = envForFixture(dir);
  const root = chromeRootFor(env, dir);
  mkdirSync(join(root, "Default"), { recursive: true });
  mkdirSync(join(root, "Profile 1"), { recursive: true });
  writeFileSync(
    join(root, "Local State"),
    JSON.stringify({
      profile: { info_cache: { Default: { name: "Personal" }, "Profile 1": { name: "Work" } } },
    }),
  );
  const defaultDb = join(root, "Default", "Network", "Cookies");
  const profile1Db = join(root, "Profile 1", "Cookies");
  if (rows.length) openCookieDb(defaultDb, rows);
  const dataDir = join(dir, "data");
  const manager = new ProfileManager({ dataDir });
  await manager.create("work");
  const options = {
    dataDir,
    platform: process.platform,
    env,
    home: dir,
    isAlive: () => false,
  };
  return { dir, env, root, defaultDb, profile1Db, dataDir, options };
}

function destDb(dataDir) {
  return join(dataDir, "chrome-profiles", "work", "Default", "Network", "Cookies");
}

function assertNoSecrets(text, secrets) {
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

test("Chrome user-data roots cover macOS, Linux and Windows standard locations", () => {
  const mac = chromeUserDataRoots("darwin", { HOME: "/Users/tester" }, "/Users/tester");
  assert.equal(
    mac.find((item) => item.id === "chrome").userDataDir,
    "/Users/tester/Library/Application Support/Google/Chrome",
  );
  assert.ok(mac.some((item) => item.id === "chromium"));

  const linux = chromeUserDataRoots("linux", { XDG_CONFIG_HOME: "/data/config" }, "/home/tester");
  assert.equal(
    linux.find((item) => item.id === "chrome").userDataDir,
    "/data/config/google-chrome",
  );
  assert.equal(linux.find((item) => item.id === "chromium").userDataDir, "/data/config/chromium");
  const linuxDefault = chromeUserDataRoots("linux", {}, "/home/tester");
  assert.equal(
    linuxDefault.find((item) => item.id === "chrome").userDataDir,
    "/home/tester/.config/google-chrome",
  );

  const win = chromeUserDataRoots(
    "win32",
    { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
    "C:\\Users\\tester",
  );
  assert.equal(
    win.find((item) => item.id === "chrome").userDataDir,
    "C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\User Data",
  );
  assert.equal(
    win.find((item) => item.id === "chromium").userDataDir,
    "C:\\Users\\tester\\AppData\\Local\\Chromium\\User Data",
  );
});

test("domain normalization and host matching enforce concrete scopes", () => {
  assert.equal(normalizeCookieDomain(".Example.COM"), "example.com");
  assert.equal(normalizeCookieDomain("https://App.Example.com:8443/path"), "app.example.com");
  assert.throws(() => normalizeCookieDomain("*.example.com"), /wildcard/);
  assert.throws(() => normalizeCookieDomain(""), /host name/);
  assert.throws(() => normalizeCookieDomain("exa mple.com"), /wildcard|whitespace/);
  assert.deepEqual(
    expandCookieDomains([".Example.com", "https://example.com/x", "api.example.com"]),
    ["example.com", "api.example.com"],
  );

  assert.equal(cookieHostMatches("example.com", "example.com"), true);
  assert.equal(cookieHostMatches(".example.com", "example.com"), true);
  assert.equal(cookieHostMatches("sub.example.com", "example.com"), true);
  assert.equal(cookieHostMatches(".example.com", "app.example.com"), true);
  assert.equal(cookieHostMatches("example.com", "app.example.com"), false);
  assert.equal(cookieHostMatches("evil-example.com", "example.com"), false);
  assert.equal(cookieHostMatches("other.test", "example.com"), false);
});

test("local discovery lists browsers and profiles with display names", async (t) => {
  const fx = await fixture(t, [cookieRow({ value: "DISCOVERY_SENTINEL" })]);
  const options = { platform: process.platform, env: fx.env, home: fx.dir };
  writeFileSync(join(fx.root, "Profile 1", "Cookies"), await readFile(fx.defaultDb));
  const found = await discoverChromeBrowsers(options);
  const chrome = found.find((browser) => browser.id === "chrome");
  assert.ok(chrome, "chrome is discovered");
  assert.equal(chrome.profiles, 2);
  assert.equal(chrome.cookieDatabases, 2);

  const profiles = await listChromeProfiles("chrome", options);
  assert.deepEqual(
    profiles.map((profile) => [profile.directory, profile.displayName]),
    [
      ["Default", "Personal"],
      ["Profile 1", "Work"],
    ],
  );
  assert.match(profiles[0].cookieDb, /Network[/\\]Cookies$/);
  assert.match(profiles[1].cookieDb, /Profile 1[/\\]Cookies$/);

  const byDisplayName = await resolveChromeProfile("chrome", "work", options);
  assert.equal(byDisplayName.directory, "Profile 1");
  const byDirectory = await resolveChromeProfile("chrome", "Default", options);
  assert.equal(byDirectory.displayName, "Personal");
  await assert.rejects(() => resolveChromeProfile("chrome", "missing", options), /not found/);
  await assert.rejects(
    () => resolveChromeProfile("unknown", "Default", options),
    /Unknown browser/,
  );
});

test("sync copies scoped cookies, preserves attributes, and never prints values", async (t) => {
  const secrets = [
    "TOP_SECRET_SESSION_VALUE",
    "PREF_SECRET_VALUE",
    "API_SECRET_VALUE",
    "EVIL_SECRET_VALUE",
    "OTHER_SECRET_VALUE",
  ];
  const rows = [
    cookieRow({
      host_key: "example.com",
      name: "sid",
      value: secrets[0],
      encrypted_value: new Uint8Array([9, 8, 7, 6]),
      path: "/",
      is_secure: 1,
      is_httponly: 1,
      samesite: 2,
      priority: 2,
    }),
    cookieRow({
      host_key: ".example.com",
      name: "pref",
      value: secrets[1],
      encrypted_value: new Uint8Array([]),
      path: "/app",
      is_secure: 0,
      is_httponly: 0,
      samesite: 1,
    }),
    cookieRow({
      host_key: "api.example.com",
      name: "token",
      value: secrets[2],
      encrypted_value: new Uint8Array([5]),
      path: "/",
      is_secure: 1,
      is_httponly: 0,
      samesite: 0,
    }),
    cookieRow({ host_key: "evil-example.com", name: "bad", value: secrets[3] }),
    cookieRow({ host_key: "other.test", name: "other", value: secrets[4] }),
  ];
  const fx = await fixture(t, rows);
  const before = await readFile(fx.defaultDb);
  const report = await syncChromeCookies({
    ...fx.options,
    sourceProfile: "Default",
    domains: ["example.com"],
    to: "work",
  });
  assert.equal(report.matched, 3);
  assert.equal(report.copied, 3);
  assert.equal(report.replaced, 0);
  assert.deepEqual(report.domains, [{ domain: "example.com", copied: 3, replaced: 0 }]);
  assertNoSecrets(JSON.stringify(report), secrets);

  const dest = readCookieRows(destDb(fx.dataDir));
  assert.equal(dest.length, 3);
  assert.deepEqual(dest.map((row) => row.host_key).sort(), [
    ".example.com",
    "api.example.com",
    "example.com",
  ]);
  const first = dest.find((row) => row.host_key === "example.com");
  assert.equal(first.name, "sid");
  assert.equal(first.value, secrets[0]);
  assert.deepEqual([...first.encrypted_value], [9, 8, 7, 6]);
  assert.equal(first.is_secure, 1n);
  assert.equal(first.is_httponly, 1n);
  assert.equal(first.samesite, 2n);
  assert.equal(first.priority, 2n);
  assert.equal(first.path, "/");
  assert.equal(first.creation_utc, 13350000000000000n);
  const pref = dest.find((row) => row.host_key === ".example.com");
  assert.equal(pref.is_secure, 0n);
  assert.equal(pref.is_httponly, 0n);
  assert.equal(pref.samesite, 1n);
  assert.equal(pref.path, "/app");
  assert.equal(pref.value, secrets[1]);

  const after = await readFile(fx.defaultDb);
  assert.deepEqual(after, before, "source profile database is untouched");
  assert.deepEqual(
    readdirSync(join(fx.root, "Default", "Network")).sort(),
    ["Cookies"],
    "no sidecar files or locks were created beside the source database",
  );

  const metaDb = new Database(destDb(fx.dataDir), { readonly: true });
  try {
    const meta = metaDb.prepare("SELECT value FROM meta WHERE key = 'version'").get();
    assert.equal(meta.value, "24");
  } finally {
    metaDb.close();
  }
});

test("sync replaces matching destination keys and keeps unrelated cookies", async (t) => {
  const fx = await fixture(t, [
    cookieRow({ host_key: "example.com", name: "sid", path: "/", value: "NEW_SESSION" }),
  ]);
  openCookieDb(destDb(fx.dataDir), [
    cookieRow({ host_key: "example.com", name: "sid", path: "/", value: "OLD_SESSION" }),
    cookieRow({ host_key: "example.com", name: "sid", path: "/other", value: "OTHER_PATH" }),
    cookieRow({ host_key: "keep.test", name: "keep", path: "/", value: "KEEP_VALUE" }),
  ]);
  const report = await syncChromeCookies({
    ...fx.options,
    sourceProfile: "Default",
    domains: ["example.com"],
    to: "work",
  });
  assert.equal(report.copied, 1);
  assert.equal(report.replaced, 1);
  const dest = readCookieRows(destDb(fx.dataDir));
  assert.equal(dest.length, 3);
  assert.equal(dest.find((row) => row.path === "/" && row.name === "sid").value, "NEW_SESSION");
  assert.equal(dest.find((row) => row.path === "/other").value, "OTHER_PATH");
  assert.equal(dest.find((row) => row.host_key === "keep.test").value, "KEEP_VALUE");
});

test("sync snapshots a live WAL source without opening or locking it in place", async (t) => {
  const fx = await fixture(t);
  const db = openCookieDb(
    fx.defaultDb,
    [cookieRow({ host_key: "wal.test", name: "sid", value: "WAL_SECRET_VALUE" })],
    { wal: true, keepOpen: true },
  );
  try {
    const walInfo = await stat(`${fx.defaultDb}-wal`);
    assert.ok(walInfo.size > 0, "fixture row lives in the WAL");
    const report = await syncChromeCookies({
      ...fx.options,
      sourceProfile: "Default",
      domains: ["wal.test"],
      to: "work",
    });
    assert.equal(report.copied, 1);
    assertNoSecrets(JSON.stringify(report), ["WAL_SECRET_VALUE"]);
    const dest = readCookieRows(destDb(fx.dataDir));
    assert.equal(dest.length, 1);
    assert.equal(dest[0].value, "WAL_SECRET_VALUE");
  } finally {
    db.close();
  }
});

test("sync refuses invalid scopes, missing/running targets, and writes no destination", async (t) => {
  const fx = await fixture(t, [cookieRow({ value: "SECRET" })]);
  await assert.rejects(
    () =>
      syncChromeCookies({
        ...fx.options,
        sourceProfile: "Default",
        domains: ["*.example.com"],
        to: "work",
      }),
    /wildcard/,
  );
  await assert.rejects(
    () =>
      syncChromeCookies({
        ...fx.options,
        sourceProfile: "Default",
        domains: ["example.com"],
        to: "missing",
      }),
    /not a managed Graft profile/,
  );
  const profilesPath = join(fx.dataDir, "profiles.json");
  const state = JSON.parse(await readFile(profilesPath, "utf8"));
  state.profiles.work.pid = 424242;
  writeFileSync(profilesPath, JSON.stringify(state));
  await assert.rejects(
    () =>
      syncChromeCookies({
        ...fx.options,
        isAlive: (pid) => pid === 424242,
        sourceProfile: "Default",
        domains: ["example.com"],
        to: "work",
      }),
    /is running/,
  );
  await assert.rejects(() => stat(destDb(fx.dataDir)), /ENOENT/);
});

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...env, GRAFT_DATA_DIR: env.GRAFT_DATA_DIR },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI commands list local profiles, sync scoped cookies, and stay host-only", async (t) => {
  const fx = await fixture(t);
  openCookieDb(fx.defaultDb, [
    cookieRow({ host_key: "app.example.com", name: "sid", value: "CLI_SECRET_VALUE" }),
    cookieRow({ host_key: "other.test", name: "other", value: "CLI_OTHER_SECRET" }),
  ]);
  const env = {
    ...fx.env,
    GRAFT_DATA_DIR: fx.dataDir,
  };
  const synced = await runCli(
    [
      "cookies",
      "sync",
      "chrome",
      "--source-profile",
      "Default",
      "--domain",
      "example.com",
      "--to",
      "work",
      "--json",
    ],
    env,
  );
  assert.equal(synced.code, 0, synced.stderr);
  const report = JSON.parse(synced.stdout);
  assert.equal(report.copied, 1);
  assert.equal(report.domains[0].domain, "example.com");
  assertNoSecrets(synced.stdout + synced.stderr, ["CLI_SECRET_VALUE", "CLI_OTHER_SECRET"]);
  assert.equal(readCookieRows(destDb(fx.dataDir))[0].value, "CLI_SECRET_VALUE");

  const humanReport = await syncChromeCookies({
    ...fx.options,
    sourceProfile: "Personal",
    domains: ["example.com"],
    to: "work",
  });
  const humanText = formatCookieSyncReport(humanReport);
  assert.match(humanText, /example\.com: 1 copied \(1 replaced\)/);
  assert.match(humanText, /Cookie values were not printed/);
  assertNoSecrets(humanText, ["CLI_SECRET_VALUE", "CLI_OTHER_SECRET"]);

  const remoteCommands = graftCommands({ remoteLabel: "remote" });
  const remoteCookies = remoteCommands.find((item) => item.name === "cookies");
  assert.ok(remoteCookies);
  for (const action of ["browsers", "profiles", "sync"]) {
    await assert.rejects(
      () => remoteCookies.run(parseArgs([action])),
      /host-only/,
      `${action} is host-only`,
    );
  }

  const command = graftCommands({}).find((item) => item.name === "cookies");
  assert.ok(command);
  assert.match(command.help, /Host-only/);
  assert.match(command.help, /--browser/);
});

test("graft space seed thin-wraps host-only scoped cookie sync and never prints values", async (t) => {
  const fx = await fixture(t);
  openCookieDb(fx.defaultDb, [
    cookieRow({ host_key: "app.example.com", name: "sid", value: "SPACE_SEED_SECRET" }),
    cookieRow({ host_key: "other.test", name: "other", value: "SPACE_OTHER_SECRET" }),
  ]);
  const env = { ...fx.env, GRAFT_DATA_DIR: fx.dataDir };
  const created = await runCli(["space", "create", "seedme", "--isolated", "--json"], env);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).space.profile, "space-seedme");

  const seeded = await runCli(
    [
      "space",
      "seed",
      "seedme",
      "--from-browser",
      "chrome",
      "--source-profile",
      "Default",
      "--domain",
      "example.com",
      "--json",
    ],
    env,
  );
  assert.equal(seeded.code, 0, seeded.stderr);
  const report = JSON.parse(seeded.stdout);
  assert.equal(report.copied, 1);
  assert.equal(report.targetProfile, "space-seedme");
  assert.equal(report.domains[0].domain, "example.com");
  assertNoSecrets(seeded.stdout + seeded.stderr, ["SPACE_SEED_SECRET", "SPACE_OTHER_SECRET"]);
  const rows = readCookieRows(
    join(fx.dataDir, "chrome-profiles", "space-seedme", "Default", "Network", "Cookies"),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].value, "SPACE_SEED_SECRET");

  // Shared Spaces have no duplicate profile to seed.
  const shared = await runCli(
    ["space", "seed", "shared", "--source-profile", "Default", "--domain", "example.com"],
    env,
  );
  assert.equal(shared.code, 1);
  assert.match(shared.stderr, /Shared/);
});
