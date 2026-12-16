import { createHash } from "node:crypto";
import { mergeRotated } from "./rotated-merge.js";
import { appendFile, chmod, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { diffModels, isEmptyDiff, type ModelDiff } from "./diff.js";
import { generateClient } from "./emit/client.js";
import { htmlReport } from "./emit/html.js";
import { toAsyncApi, toOpenApi } from "./emit/openapi.js";
import { markdownReport } from "./emit/report.js";
import { toYaml } from "./emit/yaml.js";
import type { SessionFile } from "./runtime/session.js";
import type { Overrides, SiteModel } from "./types.js";

// The registry of mapped sites on disk: ~/.site-to-api/sites/<site>/ holds the model, the
// exported spec and client, recorded flows, overrides, health and every version. Other tools
// (crawlers, browser extensions) read it and watch its events file.

export function registryRoot(): string {
  return process.env.SITE_TO_API_HOME ?? join(homedir(), ".site-to-api");
}

/**
 * Short names and well-known aliases people and agents use for a site. One canonical spelling
 * (the host the site's API and built-ins live on) so every surface — mapped operations, saved
 * abilities, built-in abilities, site.capabilities — resolves the same key.
 */
const SITE_ALIASES: Record<string, string> = {
  x: "x.com",
  twitter: "x.com",
  "twitter.com": "x.com",
  "mobile.twitter.com": "x.com",
  youtube: "youtube.com",
  "youtu.be": "youtube.com",
  "m.youtube.com": "youtube.com",
  slack: "slack.com",
  "app.slack.com": "slack.com",
  notion: "notion.so",
  "notion.com": "notion.so",
  gemini: "gemini.google.com",
  github: "github.com",
  linkedin: "linkedin.com",
  gmail: "mail.google.com",
  discord: "discord.com",
  linear: "linear.app",
  trello: "trello.com",
  airtable: "airtable.com",
  asana: "app.asana.com",
  clickup: "app.clickup.com",
  amazon: "amazon.com",
  atlassian: "atlassian.net",
};

/** The canonical host for a site key: trims a URL, drops www, and resolves known aliases. */
export function canonicalSite(site: string): string {
  const trimmed = String(site ?? "").trim();
  const host = /^[a-z]+:\/\//i.test(trimmed)
    ? new URL(trimmed).host
    : (trimmed.split("/")[0] ?? trimmed);
  const lower = host.toLowerCase().replace(/^www\./, "");
  return SITE_ALIASES[lower] ?? lower;
}

/** `https://www.shop.example/x` → `shop.example`; short keys resolve (`x` → `x.com`). */
export function siteName(input: string): string {
  return canonicalSite(input);
}

/**
 * The home page for a bare site name. Local and private-network hosts rarely serve TLS, so they
 * start on http; everything else on https. A name given with a scheme keeps it.
 */
export function siteHome(input: string): string {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const host = (trimmed.split("/")[0] ?? trimmed).toLowerCase();
  return `${plainHttpHost(host) ? "http" : "https"}://${host}/`;
}

/** Where to start on a site: an origin it was seen on before, else its home page. */
export async function siteStartUrl(input: string): Promise<string> {
  if (/^https?:\/\//i.test(input.trim())) return input.trim();
  const name = siteName(input);
  const origins = (await loadModel(name).catch(() => undefined))?.origins ?? [];
  const seen = [...origins, ...(await abilityOrigins(name))].find((origin) => {
    try {
      const url = new URL(origin);
      return url.host === name || url.hostname === name || url.hostname === `www.${name}`;
    } catch {
      return false;
    }
  });
  return seen ? seen.replace(/\/?$/, "/") : siteHome(input);
}

/**
 * Origins the site's saved abilities call, most used first. A site whose model never recorded an
 * origin (a hand-made ability, an imported pack) still names its port and scheme in its code; the
 * bare name would start on another port, where nothing is listening.
 */
async function abilityOrigins(name: string): Promise<string[]> {
  const folder = join(siteDir(name), "abilities");
  const files = await readdir(folder).catch(() => [] as string[]);
  const counts = new Map<string, number>();
  for (const file of files.filter((entry) => entry.endsWith(".json"))) {
    const text = await readFile(join(folder, file), "utf8").catch(() => "");
    for (const match of text.matchAll(/https?:\/\/[a-z0-9.[\]:-]+/gi))
      counts.set(match[0].toLowerCase(), (counts.get(match[0].toLowerCase()) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([origin]) => origin);
}

function plainHttpHost(host: string): boolean {
  const hostname = host.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/:\d+$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local"))
    return true;
  if (hostname === "::1") return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export function siteDir(site: string): string {
  return join(registryRoot(), "sites", siteName(site).replace(/:/g, "_"));
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export async function writeAtomic(path: string, content: string, mode?: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, mode ? { mode } : {});
  await rename(temporary, path);
  if (mode && process.platform !== "win32") await chmod(path, mode);
}

/**
 * Saved ability names on a site, read straight from disk. The abilities module imports this one,
 * so the registry cannot import it back; the file shape (a JSON object with a `name`) is all that
 * is needed for a listing.
 */
async function abilityNames(dir: string): Promise<string[]> {
  const folder = join(dir, "abilities");
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) =>
    file.endsWith(".json"),
  );
  const names = await Promise.all(
    files.map(async (file) => {
      const ability = await readJson<{ name?: unknown }>(join(folder, file));
      return typeof ability?.name === "string" ? ability.name : undefined;
    }),
  );
  return names.filter((name): name is string => !!name).sort((a, b) => a.localeCompare(b));
}

export async function listSites(): Promise<
  { site: string; operations: number; updated: string; abilities: string[] }[]
> {
  const root = join(registryRoot(), "sites");
  const names = await readdir(root).catch(() => [] as string[]);
  const sites = await Promise.all(
    names.map(async (name) => {
      const model = await readJson<SiteModel>(join(root, name, "model.json"));
      if (!model) return undefined;
      return {
        site: model.site,
        operations: model.operations.length,
        updated: model.generatedAt,
        abilities: await abilityNames(join(root, name)),
      };
    }),
  );
  return sites
    .filter((site): site is NonNullable<typeof site> => !!site)
    .sort((a, b) => a.site.localeCompare(b.site));
}

export const loadModel = (site: string): Promise<SiteModel | undefined> =>
  readJson<SiteModel>(join(siteDir(site), "model.json"));

export async function readOverrides(site: string): Promise<Overrides> {
  return (await readJson<Overrides>(join(siteDir(site), "overrides.json"))) ?? {};
}

export async function writeOverrides(site: string, overrides: Overrides): Promise<void> {
  await mkdir(siteDir(site), { recursive: true });
  await writeAtomic(
    join(siteDir(site), "overrides.json"),
    JSON.stringify(overrides, null, 2) + "\n",
  );
}

export interface FlowMeta {
  name: string;
  /** The capture file in the flows folder (HAR or a mitmproxy flow file). */
  file: string;
  /** Browser code that repeats the flow, so repairs can re-record it without a model. */
  steps?: string[];
  description?: string;
  startUrl?: string;
  recordedAt: string;
  storage?: { localStorage?: Record<string, string>; sessionStorage?: Record<string, string> };
}

/** Saves a capture (a HAR object, or raw file bytes with their extension) as a named flow. */
export async function saveFlow(
  site: string,
  meta: Omit<FlowMeta, "file">,
  capture: unknown,
  extension = "har",
): Promise<string> {
  const folder = join(siteDir(site), "flows");
  await mkdir(folder, { recursive: true });
  const safe = meta.name.replace(/[^\w.-]+/g, "-");
  const file = `${safe}.${extension}`;
  if (Buffer.isBuffer(capture)) await writeFile(join(folder, file), capture, { mode: 0o600 });
  else await writeAtomic(join(folder, file), JSON.stringify(capture), 0o600);
  await writeAtomic(
    join(folder, `${safe}.json`),
    JSON.stringify({ ...meta, name: safe, file }, null, 2),
    0o600,
  );
  return join(folder, file);
}

export async function listFlows(site: string): Promise<{ meta: FlowMeta; harPath: string }[]> {
  const folder = join(siteDir(site), "flows");
  const files = await readdir(folder).catch(() => [] as string[]);
  const flows = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map(async (file) => {
        const meta = await readJson<FlowMeta>(join(folder, file));
        return meta?.file ? { meta, harPath: join(folder, meta.file) } : undefined;
      }),
  );
  return flows.filter((flow): flow is NonNullable<typeof flow> => !!flow);
}

export interface VersionEntry {
  version: number;
  savedAt: string;
  operations: number;
  diff: ModelDiff;
}

export interface SaveResult {
  dir: string;
  version: number;
  diff: ModelDiff;
  changed: boolean;
}

/** Writes the model and everything generated from it; a new version only when the API changed. */
export async function saveModel(given: SiteModel, overrides: Overrides = {}): Promise<SaveResult> {
  const dir = siteDir(given.site);
  await mkdir(join(dir, "versions"), { recursive: true });
  const previous = await loadModel(given.site);
  // A same-name GraphQL operation under a new hash replaces the old one (merge on re-learn).
  const model = mergeRotated(given, previous);
  const diff = diffModels(previous, model);
  const index = (await readJson<VersionEntry[]>(join(dir, "versions", "index.json"))) ?? [];
  const changed = !previous || !isEmptyDiff(diff);
  const version = changed
    ? (index[index.length - 1]?.version ?? 0) + 1
    : (index[index.length - 1]?.version ?? 1);
  if (changed) {
    index.push({ version, savedAt: model.generatedAt, operations: model.operations.length, diff });
    await writeAtomic(join(dir, "versions", `${version}.json`), JSON.stringify(model), 0o600);
    await writeAtomic(join(dir, "versions", "index.json"), JSON.stringify(index, null, 2));
  }
  await writeAtomic(join(dir, "model.json"), JSON.stringify(model, null, 2), 0o600);
  await exportAll(model, dir, overrides);
  if (changed) await appendEvent(model.site, { type: "version", version, diff });
  return { dir, version, diff, changed };
}

/** The shareable outputs, all redacted: OpenAPI (JSON and YAML), AsyncAPI, client, reports. */
export async function exportAll(
  model: SiteModel,
  dir: string,
  overrides: Overrides = {},
): Promise<void> {
  const openapi = toOpenApi(model, overrides.redact);
  await writeAtomic(join(dir, "openapi.json"), JSON.stringify(openapi, null, 2) + "\n");
  await writeAtomic(join(dir, "openapi.yaml"), toYaml(openapi));
  const asyncapi = toAsyncApi(model);
  if (asyncapi) await writeAtomic(join(dir, "asyncapi.yaml"), toYaml(asyncapi));
  await writeAtomic(join(dir, "client.ts"), generateClient(model));
  await writeAtomic(join(dir, "report.md"), markdownReport(model, overrides.redact));
  await writeAtomic(join(dir, "report.html"), htmlReport(model, overrides.redact));
}

export async function versions(site: string): Promise<VersionEntry[]> {
  return (await readJson<VersionEntry[]>(join(siteDir(site), "versions", "index.json"))) ?? [];
}

export const loadVersion = (site: string, version: number): Promise<SiteModel | undefined> =>
  readJson<SiteModel>(join(siteDir(site), "versions", `${version}.json`));

/** The session file for one browser identity (hashed, never the raw id); legacy when unscoped. */
export function sessionFileName(browserIdentity?: string): string {
  if (!browserIdentity) return "session.json";
  return `session-${createHash("sha256").update(browserIdentity).digest("hex").slice(0, 16)}.json`;
}

export async function readSession(
  site: string,
  browserIdentity?: string,
): Promise<SessionFile | undefined> {
  const session = await readJson<SessionFile>(
    join(siteDir(site), sessionFileName(browserIdentity)),
  );
  if (!session) return undefined;
  // An identity-scoped read only ever accepts a session exported from that same profile; the
  // legacy unscoped session.json is never borrowed for a scoped call.
  if (browserIdentity && session.browserIdentity !== browserIdentity) return undefined;
  return session;
}

export async function writeSession(session: SessionFile): Promise<string> {
  await mkdir(siteDir(session.site), { recursive: true });
  const path = join(siteDir(session.site), sessionFileName(session.browserIdentity));
  await writeAtomic(path, JSON.stringify(session, null, 2), 0o600);
  return path;
}

/** Events other tools listen to: new versions, health results, repairs. One JSON per line. */
export async function appendEvent(site: string, event: Record<string, unknown>): Promise<void> {
  await mkdir(siteDir(site), { recursive: true });
  await appendFile(
    join(siteDir(site), "events.jsonl"),
    JSON.stringify({ at: new Date().toISOString(), site: siteName(site), ...event }) + "\n",
  );
}

export async function learnedNoise(): Promise<string[]> {
  return (await readJson<string[]>(join(registryRoot(), "noise.json"))) ?? [];
}

export async function addLearnedNoise(patterns: string[]): Promise<void> {
  if (!patterns.length) return;
  await mkdir(registryRoot(), { recursive: true });
  const current = await learnedNoise();
  await writeAtomic(
    join(registryRoot(), "noise.json"),
    JSON.stringify([...new Set([...current, ...patterns])], null, 2),
  );
}
