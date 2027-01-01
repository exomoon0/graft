// Store permission lock: the extension manifest, the built manifest (when built) and the store
// zip manifest must ask for exactly what store/permissions.json allows, and store/listing.md must
// explain every one of those permissions to the reviewer.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { storeManifest, storePackageFiles } from "./package-cws.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../..");
export const LOCKED_FIELDS = [
  "permissions",
  "optional_permissions",
  "host_permissions",
  "content_scripts",
  "web_accessible_resources",
];
export const SUMMARY_LIMIT = 132;

const canonical = (value) => JSON.stringify(value ?? null);

export function diffLock(manifest, lock) {
  const errors = [];
  for (const field of LOCKED_FIELDS) {
    if (canonical(manifest[field]) !== canonical(lock[field]))
      errors.push(`${field} differs from store/permissions.json`);
  }
  for (const field of Object.keys(lock)) {
    if (!field.startsWith("$") && !LOCKED_FIELDS.includes(field))
      errors.push(`store/permissions.json has an unknown field: ${field}`);
  }
  return errors;
}

export function lockedNames(lock) {
  return [
    ...(lock.permissions ?? []),
    ...(lock.optional_permissions ?? []),
    ...(lock.host_permissions ?? []),
  ];
}

export function listingSummary(listing) {
  const lines = listing.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "## Summary");
  if (start < 0) return undefined;
  return lines
    .slice(start + 1)
    .find((line) => line.trim() !== "")
    ?.trim();
}

export function listingErrors(listing, lock) {
  const errors = [];
  for (const name of lockedNames(lock)) {
    if (!listing.includes(`### \`${name}\``))
      errors.push(`store/listing.md has no justification for ${name}`);
  }
  const summary = listingSummary(listing);
  if (!summary) errors.push("store/listing.md has no summary");
  else if (summary.length > SUMMARY_LIMIT)
    errors.push(
      `store/listing.md summary is ${summary.length} characters (limit ${SUMMARY_LIMIT})`,
    );
  return errors;
}

export function packagingErrors(manifest) {
  const packed = storeManifest(manifest);
  const errors = "key" in packed ? ["store package keeps the manifest key"] : [];
  if (!("key" in manifest)) return errors;
  const rest = { ...manifest };
  delete rest.key;
  if (canonical(rest) !== canonical(packed))
    errors.push("store package changes more than the manifest key");
  return errors;
}

const SOURCE_ROOTS = [
  "browser/packages/engine/src",
  "browser/packages/boosts/src",
  "apps/chrome-extension/src",
];

function sourceFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

/** Every packaged page or file the code opens with chrome.runtime.getURL("name.ext"). */
export function getUrlTargets(repoRoot = REPO_ROOT) {
  const targets = new Set();
  for (const root of SOURCE_ROOTS)
    for (const file of sourceFiles(join(repoRoot, root))) {
      // A startsWith(getURL(...)) check only compares tab URLs; it opens nothing.
      const source = readFileSync(file, "utf8").replace(
        /startsWith\(\s*chrome\.runtime\.getURL\([^)]*\)/g,
        "",
      );
      for (const match of source.matchAll(/getURL\(\s*"([^"]+\.[a-z0-9]+)"\s*\)/g))
        targets.add(match[1]);
      for (const match of source.matchAll(/SETUP_PAGE\s*=\s*"([^"]+)"/g)) targets.add(match[1]);
    }
  return [...targets].sort();
}

export function packagedTargetErrors(targets, packagedFiles) {
  return targets
    .filter((target) => !packagedFiles.includes(target))
    .map((target) => `chrome.runtime.getURL("${target}") is not in the store package`);
}

/** chrome.permissions.request may only run in the setup page, from a click handler. */
export function gestureErrors(repoRoot = REPO_ROOT) {
  const errors = [];
  for (const root of SOURCE_ROOTS)
    for (const file of sourceFiles(join(repoRoot, root))) {
      const source = readFileSync(file, "utf8");
      if (!/permissions\??\.request\(/.test(source)) continue;
      const name = file.slice(repoRoot.length + 1);
      if (!name.endsWith("engine/src/setup-page.ts")) {
        errors.push(`${name} calls chrome.permissions.request outside the setup page`);
        continue;
      }
      if (!/addEventListener\("click",\s*\(\)\s*=>\s*void onGrant\(/.test(source))
        errors.push(`${name}: Grant is not wired to a click handler`);
      if (!/addEventListener\("click",\s*\(\)\s*=>\s*void onRemove\(/.test(source))
        errors.push(`${name}: Remove is not wired to a click handler`);
      const grant = source.slice(source.indexOf("async function onGrant"));
      const before = grant.split("chrome.permissions.request")[0].replace(/await\s+$/, "");
      if (/\bawait\b/.test(before))
        errors.push(`${name}: onGrant awaits before permissions.request and may lose the gesture`);
    }
  return errors;
}

const POLICY_TERMS = [
  [/WebSocket/i, "the local loopback WebSocket"],
  [/loopback/i, "loopback"],
  [/fetch/i, "direct extension fetch"],
  [/cookies/i, "cookies"],
  [/webhooks?/i, "optional webhooks"],
  [/tunnels?/i, "optional tunnels"],
  [/Limited Use/i, "the Limited Use statement"],
  [/userScripts/, "userScripts"],
  [/debugger/, "debugger"],
  [/remote JavaScript/i, "no remote code"],
];
const LISTING_TERMS = [
  [/WebSocket/i, "the local loopback WebSocket"],
  [/Limited Use/i, "the Limited Use statement"],
  [/Allow User Scripts/i, "Allow User Scripts"],
  [/site scripts/i, "site scripts"],
  [/Reviewer test instructions/i, "reviewer test instructions"],
  [/- \[x\] Health information/, "health data category"],
  [/- \[x\] Financial and payment information/, "financial data category"],
  [/- \[x\] Location/, "location data category"],
  [/webhooks?/i, "optional webhooks"],
];

export function disclosureErrors(listing, policy) {
  const errors = [];
  for (const [pattern, label] of POLICY_TERMS)
    if (!pattern.test(policy)) errors.push(`privacy policy does not disclose ${label}`);
  for (const [pattern, label] of LISTING_TERMS)
    if (!pattern.test(listing)) errors.push(`store listing does not disclose ${label}`);
  for (const [name, text] of [
    ["privacy policy", policy],
    ["store listing", listing],
  ])
    if (/sends nothing anywhere|talks only to the Graft program/i.test(text))
      errors.push(`${name} keeps the inaccurate "sends nothing anywhere" claim`);
  return errors;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

export function runStoreLock(repoRoot = REPO_ROOT) {
  const lock = readJson(join(repoRoot, "store/permissions.json"));
  const sourcePath = join(repoRoot, "apps/chrome-extension/manifest.native.json");
  const builtPath = join(repoRoot, "apps/chrome-extension/native-dist/manifest.json");
  const source = readJson(sourcePath);
  const errors = diffLock(source, lock).map((error) => `manifest.native.json: ${error}`);
  if (existsSync(builtPath)) {
    const built = readJson(builtPath);
    errors.push(...diffLock(built, lock).map((error) => `built manifest: ${error}`));
    errors.push(...packagingErrors(built));
  }
  errors.push(...packagingErrors(source));
  const listing = readFileSync(join(repoRoot, "store/listing.md"), "utf8");
  const policy = readFileSync(join(repoRoot, "store/privacy-policy.md"), "utf8");
  errors.push(...listingErrors(listing, lock));
  errors.push(...disclosureErrors(listing, policy));
  errors.push(...gestureErrors(repoRoot));
  if (existsSync(builtPath))
    errors.push(...packagedTargetErrors(getUrlTargets(repoRoot), storePackageFiles(repoRoot)));
  if (Number(source.minimum_chrome_version) < 138)
    errors.push("manifest.native.json minimum_chrome_version must be 138+ (Allow User Scripts)");
  return errors;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const errors = runStoreLock();
  for (const error of errors) process.stderr.write(`store lock: ${error}\n`);
  if (errors.length > 0) process.exitCode = 1;
  else process.stdout.write("store lock: ok\n");
}
