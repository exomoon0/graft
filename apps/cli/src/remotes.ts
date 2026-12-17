import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { graftDataDirectory } from "@graft/location";

// Named remote Graft daemons. The config lives beside the local Core connection file with mode
// 0600; tokens resolve from an environment variable (preferred) or from that 0600 config, and are
// never printed by list/test or included in errors.

const REMOTES_FILE = "remotes.json";

export interface RemoteEntry {
  name: string;
  url: string;
  tokenEnv?: string;
  token?: string;
  createdAt: string;
}

export interface RemoteSummary {
  name: string;
  url: string;
  tokenEnv?: string;
  tokenSource: string;
  createdAt: string;
}

export interface ResolvedRemoteTarget {
  name?: string;
  endpoint: string;
  token: string;
  /** Remote daemons invite the session after the upgrade; hello uses the invite, never the bearer. */
  invite: true;
}

export interface AddRemoteInput {
  name: string;
  url: string;
  tokenEnv?: string | undefined;
  token?: string | undefined;
}

export interface ResolveTargetOptions {
  dataDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** Explicit token override (SDK connect({ host, token })). */
  token?: string | undefined;
}

export interface ResolvedCliTarget {
  target?: ResolvedRemoteTarget;
  browser?: string;
}

export function remotesPath(dataDir: string = graftDataDirectory()): string {
  return join(dataDir, REMOTES_FILE);
}

export function validateRemoteName(name: string | undefined): string {
  const value = String(name ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value))
    throw new Error(
      "Remote name must be 1-32 characters: a-z, 0-9, - and _ (starting with a letter or digit).",
    );
  return value;
}

function assertRemoteUrlShape(url: URL): void {
  if (url.protocol !== "ws:" && url.protocol !== "wss:")
    throw new Error("Remote URL must start with ws:// or wss://.");
  if (url.username || url.password)
    throw new Error("Remote URL must not include credentials; use --token-env or --token.");
  if (!url.hostname) throw new Error("Remote URL needs a host.");
  if (url.search || url.hash)
    throw new Error("Remote URL must not include a query or fragment (keep tokens out of URLs).");
}

export function validateRemoteUrl(raw: string | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Remote URL is required: ws://host:port/core/v1 or wss://...");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid remote URL: ${value}`);
  }
  assertRemoteUrlShape(url);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/core/v1";
  return url.toString();
}

export function validateTokenEnv(value: string | undefined): string {
  const env = String(value ?? "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env))
    throw new Error(
      "--token-env must be an environment variable name (letters, digits and _, not starting with a digit).",
    );
  return env;
}

function validateTokenValue(token: string): string {
  const value = String(token ?? "");
  if (!/^[\x21-\x7e]{1,512}$/.test(value))
    throw new Error("Remote token must be 1-512 printable ASCII characters without spaces.");
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function parseEntry(value: unknown): RemoteEntry {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid remote entry in remotes.json.");
  const row = value as Record<string, unknown>;
  const name = validateRemoteName(optionalString(row.name));
  const url = validateRemoteUrl(optionalString(row.url));
  const tokenEnvRaw = optionalString(row.tokenEnv);
  const tokenEnv = tokenEnvRaw ? validateTokenEnv(tokenEnvRaw) : undefined;
  const tokenRaw = optionalString(row.token);
  const token = tokenRaw ? validateTokenValue(tokenRaw) : undefined;
  const createdAt = optionalString(row.createdAt) ?? new Date(0).toISOString();
  return { name, url, ...(tokenEnv ? { tokenEnv } : {}), ...(token ? { token } : {}), createdAt };
}

async function assertPrivateConfigFile(path: string): Promise<boolean> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (stats.isSymbolicLink()) throw new Error(`Refusing ${path}: it is a symbolic link.`);
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0)
    throw new Error(
      `Refusing to read ${path}: mode ${(stats.mode & 0o777).toString(8)} is readable by others; ` +
        `it must be 600 (run: chmod 600 ${path}).`,
    );
  return true;
}

function remoteListOf(parsed: unknown, path: string): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { remotes?: unknown }).remotes)
  )
    return (parsed as { remotes: unknown[] }).remotes;
  throw new Error(`Invalid remote config in ${path}: expected a list of remotes.`);
}

function assertUniqueNames(entries: RemoteEntry[]): void {
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name))
      throw new Error(`Invalid remote config: duplicate remote ${entry.name}.`);
    names.add(entry.name);
  }
}

export async function readRemotes(dataDir: string = graftDataDirectory()): Promise<RemoteEntry[]> {
  const path = remotesPath(dataDir);
  if (!(await assertPrivateConfigFile(path))) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    throw new Error(`Invalid remote config in ${path}: not valid JSON.`);
  }
  const entries = remoteListOf(parsed, path).map(parseEntry);
  assertUniqueNames(entries);
  return entries;
}

async function writeRemotes(entries: RemoteEntry[], dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = remotesPath(dataDir);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, JSON.stringify({ remotes: entries }, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temp, 0o600);
  await rename(temp, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

export async function addRemote(
  input: AddRemoteInput,
  dataDir: string = graftDataDirectory(),
): Promise<RemoteEntry> {
  const name = validateRemoteName(input.name);
  const url = validateRemoteUrl(input.url);
  if (input.tokenEnv !== undefined && input.token !== undefined)
    throw new Error("Pass either --token-env or --token, not both.");
  const tokenEnv = input.tokenEnv !== undefined ? validateTokenEnv(input.tokenEnv) : undefined;
  const token = input.token !== undefined ? validateTokenValue(input.token) : undefined;
  const entries = await readRemotes(dataDir);
  if (entries.some((entry) => entry.name === name))
    throw new Error(`Remote ${name} already exists. Remove it first: graft remote remove ${name}.`);
  const entry: RemoteEntry = {
    name,
    url,
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(token ? { token } : {}),
    createdAt: new Date().toISOString(),
  };
  entries.push(entry);
  await writeRemotes(entries, dataDir);
  return entry;
}

export async function removeRemote(
  name: string,
  dataDir: string = graftDataDirectory(),
): Promise<boolean> {
  const target = validateRemoteName(name);
  const entries = await readRemotes(dataDir);
  const remaining = entries.filter((entry) => entry.name !== target);
  if (remaining.length === entries.length) return false;
  await writeRemotes(remaining, dataDir);
  return true;
}

export function tokenSourceOf(entry: RemoteEntry, env: NodeJS.ProcessEnv = process.env): string {
  if (entry.tokenEnv) return `env:${entry.tokenEnv}`;
  if (entry.token) return "config";
  return env.GRAFT_REMOTE_TOKEN ? "env:GRAFT_REMOTE_TOKEN" : "none";
}

export async function listRemotes(
  dataDir: string = graftDataDirectory(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<RemoteSummary[]> {
  const entries = await readRemotes(dataDir);
  return [...entries]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => ({
      name: entry.name,
      url: entry.url,
      ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
      tokenSource: tokenSourceOf(entry, env),
      createdAt: entry.createdAt,
    }));
}

export function resolveRemoteToken(
  entry: RemoteEntry,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (entry.tokenEnv) {
    const value = env[entry.tokenEnv];
    if (!value)
      throw new Error(
        `Remote ${entry.name} reads its token from ${entry.tokenEnv}, but that environment variable is not set.`,
      );
    return validateTokenValue(value.trim());
  }
  if (entry.token) return validateTokenValue(entry.token);
  const fallback = env.GRAFT_REMOTE_TOKEN;
  if (fallback) return validateTokenValue(fallback.trim());
  throw new Error(
    `Remote ${entry.name} has no token. Set GRAFT_REMOTE_TOKEN, pass --token-env <ENV> when adding it, or store one in the 0600 config.`,
  );
}

async function directTarget(
  value: string,
  options: ResolveTargetOptions,
  explicitToken: string | undefined,
): Promise<ResolvedRemoteTarget> {
  const endpoint = validateRemoteUrl(value);
  const env = options.env ?? process.env;
  const token = explicitToken ?? env.GRAFT_REMOTE_TOKEN?.trim();
  if (!token)
    throw new Error("A remote URL needs a token. Set GRAFT_REMOTE_TOKEN or pass token explicitly.");
  return { endpoint, token: validateTokenValue(token), invite: true };
}

async function namedTarget(
  name: string,
  options: ResolveTargetOptions,
  explicitToken: string | undefined,
): Promise<ResolvedRemoteTarget> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? graftDataDirectory();
  const entries = await readRemotes(dataDir);
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry)
    throw new Error(
      `Unknown remote "${name}". Add it: graft remote add ${name} <url> [--token-env ENV] (see graft remote list).`,
    );
  const token = explicitToken ?? resolveRemoteToken(entry, env);
  return { name: entry.name, endpoint: entry.url, token, invite: true };
}

/** Resolves a remote name or ws:// URL to an endpoint and token without logging the token. */
export async function resolveHostTarget(
  hostSpec: string,
  options: ResolveTargetOptions = {},
): Promise<ResolvedRemoteTarget> {
  const value = String(hostSpec ?? "").trim();
  if (!value) throw new Error("--host needs a remote name or a ws:// / wss:// URL.");
  const explicitToken = options.token !== undefined ? validateTokenValue(options.token) : undefined;
  if (/^wss?:\/\//i.test(value)) return directTarget(value, options, explicitToken);
  return namedTarget(validateRemoteName(value), options, explicitToken);
}

/** Parses `--browser <profile>` or `--browser <profile>@<remote>`. */
export function parseBrowserTarget(value: string | undefined): {
  browser?: string;
  remote?: string;
} {
  if (value === undefined) return {};
  const raw = String(value);
  if (!raw) return {};
  const parts = raw.split("@");
  if (parts.length === 1) return { browser: raw };
  if (parts.length !== 2)
    throw new Error("--browser takes <profile> or <profile>@<remote> (only one @).");
  const profile = parts[0] ?? "";
  const remote = parts[1] ?? "";
  if (!profile) throw new Error("--browser needs a profile name before @.");
  if (!remote) throw new Error("--browser needs a remote name after @.");
  return { browser: profile, remote: validateRemoteName(remote) };
}

/** Resolves --host and --browser (including profile@remote) for CLI commands. */
export async function resolveCliTarget(
  input: { host?: string | undefined; browser?: string | undefined },
  options: ResolveTargetOptions = {},
): Promise<ResolvedCliTarget> {
  const parsed = parseBrowserTarget(input.browser);
  if (input.host !== undefined && parsed.remote && input.host.trim() !== parsed.remote)
    throw new Error(
      `--host ${input.host} and --browser ${input.browser} name different remotes; use one remote.`,
    );
  const spec = input.host ?? parsed.remote;
  const target = spec ? await resolveHostTarget(spec, options) : undefined;
  return {
    ...(target ? { target } : {}),
    ...(parsed.browser !== undefined ? { browser: parsed.browser } : {}),
  };
}

/** Replaces any secret values in a message before it is printed or thrown. */
export function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let text = String(message);
  const ordered = [...new Set(secrets.filter((secret): secret is string => Boolean(secret)))].sort(
    (left, right) => right.length - left.length,
  );
  for (const secret of ordered) text = text.split(secret).join("[redacted]");
  return text;
}
