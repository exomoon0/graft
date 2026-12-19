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
  /** Browser profiles the owner authorized on this remote (names or client ids). */
  profiles?: string[];
  /** Default profile to route browser steps to when --browser is omitted. */
  profile?: string;
  createdAt: string;
  /** Set when a server-side revocation was requested but not yet acknowledged by the remote. */
  revokePendingAt?: string;
}

export interface RemoteSummary {
  name: string;
  url: string;
  tokenEnv?: string;
  tokenSource: string;
  createdAt: string;
  profiles?: string[];
  profile?: string;
  /** A server-side revocation was requested and has not been acknowledged yet. */
  revocationPending?: boolean;
}

export interface ResolvedRemoteTarget {
  name?: string;
  endpoint: string;
  token: string;
  /** Remote daemons invite the session after the upgrade; hello uses the invite, never the bearer. */
  invite: boolean;
  /** Authorized browser profiles from remotes.json (named remotes only). */
  profiles?: string[];
  /** Default pinned browser profile from remotes.json (named remotes only). */
  profile?: string;
}

export interface AddRemoteInput {
  name: string;
  url: string;
  tokenEnv?: string | undefined;
  token?: string | undefined;
  profile?: string | undefined;
  profiles?: string[] | undefined;
}

export interface AuthorizeRemoteInput {
  profiles?: string[] | undefined;
  profile?: string | undefined;
  clearProfile?: boolean | undefined;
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

const PAIR_URL_ID = /^[A-Za-z0-9_-]{8,80}$/;

export function isPairUrl(value: string): boolean {
  return /^pair:\/\//i.test(String(value ?? "").trim());
}

function assertPairUrlShape(url: URL): void {
  if (url.username || url.password) throw new Error("Pairing URLs must not include credentials.");
  if (!PAIR_URL_ID.test(url.hostname)) throw new Error("Pairing URL must be pair://<pairing-id>.");
  if (url.search || url.hash) throw new Error("Pairing URL must not include a query or fragment.");
  if (url.pathname && url.pathname !== "/" && url.pathname !== "/core/v1")
    throw new Error("Pairing URL must be pair://<pairing-id>.");
}

function assertWebsocketUrlShape(url: URL): void {
  if (url.protocol !== "ws:" && url.protocol !== "wss:")
    throw new Error("Remote URL must start with ws:// or wss:// (or pair:// for a paired link).");
  if (url.username || url.password)
    throw new Error("Remote URL must not include credentials; use --token-env or --token.");
  if (!url.hostname) throw new Error("Remote URL needs a host.");
  if (url.search || url.hash)
    throw new Error("Remote URL must not include a query or fragment (keep tokens out of URLs).");
}

function assertRemoteUrlShape(url: URL): void {
  if (url.protocol === "pair:") assertPairUrlShape(url);
  else assertWebsocketUrlShape(url);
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
  if (url.protocol === "pair:") return `pair://${url.hostname}`;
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

function hasControlOrComma(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || char === ",") return true;
  }
  return false;
}

export function validateRemoteProfile(value: string | undefined): string {
  const profile = String(value ?? "").trim();
  if (!profile || profile.length > 80 || hasControlOrComma(profile))
    throw new Error(
      "Remote profile must be 1-80 printable characters without commas (a Chrome profile name or client id).",
    );
  return profile;
}

function normalizeProfiles(raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const profiles: string[] = [];
  for (const item of raw) {
    const profile = validateRemoteProfile(item);
    if (!profiles.includes(profile)) profiles.push(profile);
  }
  if (!profiles.length) throw new Error("At least one authorized profile is required.");
  return profiles;
}

function requireAuthorizedDefault(
  profile: string | undefined,
  profiles: string[] | undefined,
): void {
  if (profile && profiles && !profiles.includes(profile))
    throw new Error(`Default profile "${profile}" must be one of the authorized profiles.`);
}

function profileFields(
  profilesRaw: readonly string[] | undefined,
  profileRaw: string | undefined,
): { profiles?: string[]; profile?: string } {
  const profiles = normalizeProfiles(profilesRaw);
  const profile = profileRaw !== undefined ? validateRemoteProfile(profileRaw) : undefined;
  requireAuthorizedDefault(profile, profiles);
  if (profile && !profiles) return { profiles: [profile], profile };
  const only = profiles?.length === 1 ? profiles[0] : undefined;
  const chosen = profile ?? only;
  return {
    ...(profiles ? { profiles } : {}),
    ...(chosen ? { profile: chosen } : {}),
  };
}

function parseProfileFields(row: Record<string, unknown>): {
  profiles?: string[];
  profile?: string;
} {
  let profilesRaw: string[] | undefined;
  if (row.profiles !== undefined) {
    if (!Array.isArray(row.profiles) || !row.profiles.every((item) => typeof item === "string"))
      throw new Error("Invalid remote entry in remotes.json: profiles must be a list of names.");
    profilesRaw = row.profiles as string[];
  }
  const profileRaw = row.profile !== undefined ? optionalString(row.profile) : undefined;
  if (row.profile !== undefined && !profileRaw)
    throw new Error("Invalid remote entry in remotes.json: profile must be a non-empty string.");
  return profileFields(profilesRaw, profileRaw);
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
  const revokePendingAt = optionalString(row.revokePendingAt);
  return {
    name,
    url,
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(token ? { token } : {}),
    ...parseProfileFields(row),
    createdAt,
    ...(revokePendingAt ? { revokePendingAt } : {}),
  };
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
  const scoped = profileFields(input.profiles, input.profile);
  const entries = await readRemotes(dataDir);
  if (entries.some((entry) => entry.name === name))
    throw new Error(`Remote ${name} already exists. Remove it first: graft remote remove ${name}.`);
  const entry: RemoteEntry = {
    name,
    url,
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(token ? { token } : {}),
    ...scoped,
    createdAt: new Date().toISOString(),
  };
  entries.push(entry);
  await writeRemotes(entries, dataDir);
  return entry;
}

export async function upsertRemote(
  input: AddRemoteInput,
  dataDir: string = graftDataDirectory(),
): Promise<RemoteEntry> {
  const name = validateRemoteName(input.name);
  const url = validateRemoteUrl(input.url);
  if (input.tokenEnv !== undefined && input.token !== undefined)
    throw new Error("Pass either --token-env or --token, not both.");
  const tokenEnv = input.tokenEnv !== undefined ? validateTokenEnv(input.tokenEnv) : undefined;
  const token = input.token !== undefined ? validateTokenValue(input.token) : undefined;
  const scoped = profileFields(input.profiles, input.profile);
  const entries = await readRemotes(dataDir);
  const existing = entries.find((entry) => entry.name === name);
  const entry: RemoteEntry = {
    name,
    url,
    ...(tokenEnv ? { tokenEnv } : {}),
    ...(token ? { token } : {}),
    ...scoped,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  const next = existing
    ? entries.map((candidate) => (candidate.name === name ? entry : candidate))
    : [...entries, entry];
  await writeRemotes(next, dataDir);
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

function updatedProfileScope(
  entry: RemoteEntry,
  input: AuthorizeRemoteInput,
): { profiles?: string[]; profile?: string } {
  const profiles =
    input.profiles !== undefined ? normalizeProfiles(input.profiles) : entry.profiles;
  const requested =
    input.profile !== undefined ? validateRemoteProfile(input.profile) : entry.profile;
  const profile = input.clearProfile ? undefined : requested;
  if (!profile) return profiles ? { profiles } : {};
  if (!profiles) return { profiles: [profile], profile };
  requireAuthorizedDefault(profile, profiles);
  return { profiles, profile };
}

export async function authorizeRemote(
  name: string,
  input: AuthorizeRemoteInput,
  dataDir: string = graftDataDirectory(),
): Promise<RemoteEntry> {
  const target = validateRemoteName(name);
  const entries = await readRemotes(dataDir);
  const entry = entries.find((candidate) => candidate.name === target);
  if (!entry)
    throw new Error(`Unknown remote "${target}". Add it: graft remote add ${target} <url>.`);
  const scoped = updatedProfileScope(entry, input);
  const updated: RemoteEntry = {
    name: entry.name,
    url: entry.url,
    ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
    ...(entry.token ? { token: entry.token } : {}),
    ...scoped,
    createdAt: entry.createdAt,
    ...(entry.revokePendingAt ? { revokePendingAt: entry.revokePendingAt } : {}),
  };
  const next = entries.map((candidate) => (candidate.name === target ? updated : candidate));
  await writeRemotes(next, dataDir);
  return updated;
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
      ...(entry.profiles ? { profiles: [...entry.profiles] } : {}),
      ...(entry.profile ? { profile: entry.profile } : {}),
      ...(entry.revokePendingAt ? { revocationPending: true } : {}),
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
  return { endpoint, token: validateTokenValue(token), invite: !isPairUrl(endpoint) };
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
  return {
    name: entry.name,
    endpoint: entry.url,
    token,
    invite: !isPairUrl(entry.url),
    ...(entry.profiles ? { profiles: [...entry.profiles] } : {}),
    ...(entry.profile ? { profile: entry.profile } : {}),
  };
}

/**
 * Applies the remote's owner-authorized profile list to a requested browser profile. Once a
 * named remote authorizes profiles, an unauthorized or missing multi-profile choice fails closed;
 * it never falls back to another connected profile.
 */
export function resolveRemoteProfile(
  target: ResolvedRemoteTarget,
  requested: string | undefined,
): string | undefined {
  const authorized = target.profiles ?? (target.profile ? [target.profile] : []);
  if (requested !== undefined) {
    const profile = validateRemoteProfile(requested);
    if (authorized.length && !authorized.includes(profile))
      throw new Error(
        `REMOTE_PROFILE_DENIED: profile "${profile}" is not authorized for remote "${target.name ?? "remote"}" ` +
          `(authorized: ${authorized.join(", ")}).`,
      );
    return profile;
  }
  if (!target.name || !authorized.length) return undefined;
  if (target.profile) return target.profile;
  if (authorized.length === 1) return authorized[0];
  throw new Error(
    `REMOTE_PROFILE_REQUIRED: remote "${target.name}" authorizes multiple profiles (${authorized.join(", ")}) ` +
      `and has no default; pass --browser <profile> or pin one with graft remote authorize ${target.name} --profile <profile>.`,
  );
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
  const browser = target ? resolveRemoteProfile(target, parsed.browser) : parsed.browser;
  return {
    ...(target ? { target } : {}),
    ...(browser !== undefined ? { browser } : {}),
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

export interface RemoteRevocationOutcome {
  name: string;
  acknowledged: boolean;
  localPairingRemoved: boolean;
  connectionsClosed?: number;
  pendingSince?: string;
  error?: string;
}

export interface RemoteRevokeOptions {
  dataDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** Test override for the connection that asks the remote daemon to revoke. */
  request?: (
    target: ResolvedRemoteTarget,
  ) => Promise<
    { ok: true; connectionsClosed: number; error?: string } | { ok: false; error: string }
  >;
}

type RevokeAnswer =
  { ok: true; connectionsClosed: number; error?: string } | { ok: false; error: string };

async function revokePairTarget(
  client: Awaited<ReturnType<typeof import("./client.js").GraftClient.connect>>,
  endpoint: string,
): Promise<RevokeAnswer> {
  const pairingId = endpoint.replace(/^pair:\/\//i, "").split("/")[0] ?? "";
  const reply = await client.pair({ action: "revoke", deviceId: pairingId });
  return reply.deviceRemoved === true || reply.pairingRemoved === true
    ? { ok: true, connectionsClosed: 1 }
    : { ok: false, error: "no paired device matched this pairing" };
}

async function askRemoteToRevoke(target: ResolvedRemoteTarget): Promise<RevokeAnswer> {
  const { GraftClient } = await import("./client.js");
  let client: Awaited<ReturnType<typeof GraftClient.connect>> | undefined;
  try {
    client = await GraftClient.connect({
      endpoint: target.endpoint,
      token: target.token,
      invite: target.invite,
    });
    if (isPairUrl(target.endpoint)) return await revokePairTarget(client, target.endpoint);
    const reply = await client.remoteRevoke(10_000);
    if (reply.ok !== true || reply.revoked !== true)
      return {
        ok: false,
        error: String(reply.error ?? "the remote daemon did not confirm the revocation"),
      };
    if (typeof reply.error === "string" && reply.error)
      return {
        ok: false,
        error: `non-durable revocation acknowledgement: ${reply.error}`,
      };
    return {
      ok: true,
      connectionsClosed: Number(reply.connectionsClosed ?? 0),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: redactSecrets(message, [target.token]) };
  } finally {
    client?.close();
  }
}

/**
 * Explicit server-side revocation of one remote pairing: the remote daemon must acknowledge the
 * revocation before the local pairing entry is removed. An unreachable daemon records a pending
 * revocation on the entry (never a silent local forget), which the next run clears on ack.
 */
export async function revokeRemote(
  name: string,
  options: RemoteRevokeOptions = {},
): Promise<RemoteRevocationOutcome> {
  const target = validateRemoteName(name);
  const dataDir = options.dataDir ?? graftDataDirectory();
  const entries = await readRemotes(dataDir);
  const entry = entries.find((candidate) => candidate.name === target);
  if (!entry)
    throw new Error(`No remote named ${target}. Add one first: graft remote add ${target} <url>.`);
  const resolved = {
    name: entry.name,
    endpoint: entry.url,
    token: resolveRemoteToken(entry, options.env ?? process.env),
    invite: !isPairUrl(entry.url),
  };
  const ask = options.request ?? askRemoteToRevoke;
  const answer = await ask(resolved);
  if (!answer.ok) {
    const pendingSince = entry.revokePendingAt ?? new Date().toISOString();
    const next = entries.map((candidate) =>
      candidate.name === target ? { ...candidate, revokePendingAt: pendingSince } : candidate,
    );
    await writeRemotes(next, dataDir);
    return {
      name: target,
      acknowledged: false,
      localPairingRemoved: false,
      pendingSince,
      error: answer.error,
    };
  }
  await writeRemotes(
    entries.filter((candidate) => candidate.name !== target),
    dataDir,
  );
  return {
    name: target,
    acknowledged: true,
    localPairingRemoved: true,
    connectionsClosed: answer.connectionsClosed,
    ...(answer.error ? { error: answer.error } : {}),
  };
}
