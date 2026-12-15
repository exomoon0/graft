import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { hostOf, sameSite } from "./match.js";

// Opt-in local password-manager CLI bridge for sign-in (`bu.signIn()`).
//
// Off by default: with no `GRAFT_VAULT_CLI` in the daemon environment this module
// does nothing and the login answer is exactly what it was before (no saved login,
// so the engine falls back as it always did). When the user sets
// `GRAFT_VAULT_CLI=op`, `bw`, `pass-cli` (comma-separated, tried in that order),
// a login request is answered from that locally installed, locally unlocked CLI.
//
// The secret never leaves the local machine pair: the CLI's JSON is parsed here,
// the username/password exist only as process-local variables, and they are
// handed to the browser engine over the same host channel every other login
// answer uses, where the engine types them in over the DevTools protocol. They
// are never returned to agent code, logged, put in argv, or written to disk by
// this module. Errors are mapped to fixed generic reasons: raw CLI output is
// never propagated, and any string that does leave here passes `scrubVaultText`.
//
// Fallback order when this bridge cannot answer (absent CLI, locked vault, no
// item for this origin): the engine's existing saved-login path runs next (the
// password-manager extension suggestion when that opt-in is on, else the
// browser's own saved login), and finally the user is handed the tab. This
// module never depends on either of those steps existing.
//
// Lockout avoidance: a credential the site refuses is never filled twice. The
// engine records a refused vault login per tab (see the sign-in guard in the
// engine) and short-circuits a repeat fill of the same login on that tab.

export type VaultCliId = "op" | "bw" | "pass-cli";

export const VAULT_CLIS: readonly VaultCliId[] = ["op", "bw", "pass-cli"];

/** The environment key that opts in, e.g. `GRAFT_VAULT_CLI=op,bw`. Unset means off. */
export const VAULT_CLI_ENV = "GRAFT_VAULT_CLI";

export interface VaultLogin {
  id: string;
  name: string;
  username: string;
  password: string;
  hasTotp: boolean;
}

export interface VaultRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one CLI with an argv array (never a shell string). Injected by tests. */
export type VaultRunner = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env: Record<string, string | undefined> },
) => Promise<VaultRunResult>;

export interface VaultLookupOptions {
  env?: Record<string, string | undefined>;
  runner?: VaultRunner;
  timeoutMs?: number;
}

export type VaultLookup =
  | { status: "found"; provider: string; logins: VaultLogin[] }
  | { status: "no-match"; provider: string }
  | { status: "unavailable"; reason: "absent" | "locked" | "error" }
  /** Nothing configured: the bridge is off, so no detail is added either. */
  | { status: "off" };

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 8 * 1024 * 1024;

/** The configured CLIs in order, or [] when the bridge is off (the default). */
export function parseVaultCliConfig(env: Record<string, string | undefined>): VaultCliId[] {
  const raw = env[VAULT_CLI_ENV];
  if (!raw) return [];
  const out: VaultCliId[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if ((VAULT_CLIS as readonly string[]).includes(id) && !out.includes(id as VaultCliId))
      out.push(id as VaultCliId);
  }
  return out;
}

/**
 * Finds an executable on PATH entries directly (the `command -v` check, done
 * without a shell). Returns the absolute path or undefined when absent.
 */
export function findOnPath(bin: string, pathEnv: string | undefined): string | undefined {
  if (!pathEnv) return undefined;
  const names = process.platform === "win32" ? [bin, `${bin}.exe`] : [bin];
  for (const dir of pathEnv.split(process.platform === "win32" ? ";" : ":"))
    if (dir)
      for (const name of names) {
        const candidate = join(dir, name);
        try {
          accessSync(candidate, constants.X_OK);
          if (statSync(candidate).isFile()) return candidate;
        } catch {
          // Not here; keep looking.
        }
      }
  return undefined;
}

const defaultRunner: VaultRunner = (file, args, { timeoutMs, env }) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, shell: false, windowsHide: true, env },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

/**
 * Removes everything that must not travel: values this lookup handled, plus
 * anything shaped like `password=...` or a bare long token. Applied to every
 * string that leaves the adapter; CLI stderr itself is never included at all.
 */
export function scrubVaultText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("[removed]");
  out = out.replace(
    /\b(password|passwd|pwd|secret|token)\b\s*[:=]\s*\S+/gi,
    (_match, key: string) => `${key}=[removed]`,
  );
  out = out.replace(/[A-Za-z0-9+/_=-]{40,}/g, "[removed]");
  return out;
}

interface CliContext {
  file: string;
  run: (args: readonly string[]) => Promise<VaultRunResult>;
  secrets: string[];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Item URL hosts (www-stripped) from a list of URL-ish values. */
function hostsOf(values: readonly unknown[]): string[] {
  const hosts: string[] = [];
  for (const value of values) {
    const host = typeof value === "string" ? hostOf(value) : undefined;
    if (host) hosts.push(host);
  }
  return hosts;
}

/**
 * Registrable-domain rule (see match.ts): a saved host matches pages sharing its eTLD+1 —
 * itself and its subdomains included, a different registrable domain (evil.co.uk for
 * toolkit.co.uk) never.
 */
function matchesOrigin(savedHosts: readonly string[], pageHost: string): boolean {
  return savedHosts.some((host) => sameSite(host, pageHost));
}

function opFieldValue(item: Record<string, unknown>, purpose: string, id: string): string {
  for (const field of asArray(item.fields)) {
    const record = asRecord(field);
    if (!record) continue;
    const isPurpose = textOf(record.purpose).toUpperCase() === purpose;
    const isId =
      textOf(record.id).toLowerCase() === id || textOf(record.label).toLowerCase() === id;
    if (isPurpose || isId) return textOf(record.value);
  }
  return "";
}

/**
 * `op whoami --format json` decides signed-in/unlocked; `op item list
 * --categories Login --format json` finds candidates by their `urls[].href`;
 * `op item get <id> --format json` reads one item, whose `fields[]` carry
 *purpose USERNAME/PASSWORD values. The id goes in argv, never a secret.
 */
async function lookupOp(
  ctx: CliContext,
  pageHost: string,
): Promise<VaultLogin[] | "locked" | "error"> {
  const who = await ctx.run(["whoami", "--format", "json"]);
  if (who.code !== 0) return "locked";
  const list = await ctx.run(["item", "list", "--categories", "Login", "--format", "json"]);
  if (list.code !== 0) return "error";
  const items = asArray(parseJson(list.stdout));
  const logins: VaultLogin[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const urls = asArray(record.urls).map((entry) => textOf(asRecord(entry)?.href));
    if (!matchesOrigin(hostsOf(urls), pageHost)) continue;
    const id = textOf(record.id);
    const got = await ctx.run(["item", "get", id, "--format", "json"]);
    if (got.code !== 0) return "error";
    const full = asRecord(parseJson(got.stdout)) ?? record;
    const username = opFieldValue(full, "USERNAME", "username");
    const password = opFieldValue(full, "PASSWORD", "password");
    if (!password) continue;
    ctx.secrets.push(password);
    logins.push({
      id,
      name: textOf(full.title) || textOf(record.title),
      username,
      password,
      hasTotp: false,
    });
  }
  return logins;
}

/**
 * `bw status` reports `unlocked` only when the vault is open with a session;
 * `bw list items --url <url>` returns login items whose `login.uris[]` name
 * the origin. We still re-match the returned URIs here before trusting them.
 */
async function lookupBw(
  ctx: CliContext,
  url: string,
  pageHost: string,
): Promise<VaultLogin[] | "locked" | "error"> {
  const status = await ctx.run(["status"]);
  if (status.code !== 0) return "locked";
  const parsed = asRecord(parseJson(status.stdout));
  if (textOf(parsed?.status) !== "unlocked") return "locked";
  const list = await ctx.run(["list", "items", "--url", url]);
  if (list.code !== 0) return "error";
  return bwLogins(asArray(parseJson(list.stdout)), pageHost, ctx.secrets);
}

/** The returned items whose own URIs name this origin, type login only. */
function bwLogins(items: readonly unknown[], pageHost: string, secrets: string[]): VaultLogin[] {
  const logins: VaultLogin[] = [];
  for (const item of items) {
    const record = asRecord(item);
    const login = asRecord(record?.login);
    if (!record || !login) continue;
    if (typeof record.type === "number" && record.type !== 1) continue;
    const uris = asArray(login.uris).map((entry) => textOf(asRecord(entry)?.uri));
    if (!matchesOrigin(hostsOf(uris), pageHost)) continue;
    const password = textOf(login.password);
    if (!password) continue;
    secrets.push(password);
    logins.push({
      id: textOf(record.id),
      name: textOf(record.name),
      username: textOf(login.username),
      password,
      hasTotp: false,
    });
  }
  return logins;
}

/** Login-ish fields from one item view: flat, or under `content`. */
function passLoginFields(record: Record<string, unknown>): {
  username: string;
  password: string;
  urls: string[];
  title: string;
} {
  const content = asRecord(record.content) ?? record;
  const urlsValue = content.urls ?? record.urls;
  const urls = (Array.isArray(urlsValue) ? urlsValue : [urlsValue]).map((entry) =>
    typeof entry === "string" ? entry : textOf(asRecord(entry)?.href ?? asRecord(entry)?.uri),
  );
  return {
    username: textOf(content.username ?? content.email),
    password: textOf(content.password),
    urls,
    title: textOf(content.title ?? record.title),
  };
}

/**
 * `pass-cli vault list --output json` lists vaults (and fails while no usable
 * session exists, which is the locked check); `pass-cli item list --share-id
 * <id> --filter-type login --output json` lists one vault's logins with urls;
 * `pass-cli item view --share-id <id> --item-id <id> --output json` reads the
 * matched item, whose login fields sit flat or under `content`.
 */
async function lookupPassCli(
  ctx: CliContext,
  pageHost: string,
): Promise<VaultLogin[] | "locked" | "error"> {
  const shareIds = await passShareIds(ctx);
  if (shareIds === "locked") return "locked";
  const logins: VaultLogin[] = [];
  for (const shareId of shareIds) {
    const items = await passItems(ctx, shareId);
    if (items === "error") return "error";
    for (const item of items) {
      const login = await passViewedLogin(ctx, shareId, item, pageHost);
      if (login === "error") return "error";
      if (login) logins.push(login);
    }
  }
  return logins;
}

async function passShareIds(ctx: CliContext): Promise<string[] | "locked"> {
  const vaultsRun = await ctx.run(["vault", "list", "--output", "json"]);
  if (vaultsRun.code !== 0) return "locked";
  const parsed = parseJson(vaultsRun.stdout);
  const vaults = asArray(
    Array.isArray(parsed) ? parsed : (asRecord(parsed)?.vaults ?? asRecord(parsed)?.shares),
  );
  const shareIds: string[] = [];
  for (const vault of vaults) {
    const shareId = shareIdOf(asRecord(vault));
    if (shareId) shareIds.push(shareId);
  }
  return shareIds;
}

function shareIdOf(record: Record<string, unknown> | undefined): string {
  return textOf(record?.share_id ?? record?.id ?? record?.shareId);
}

async function passItems(ctx: CliContext, shareId: string): Promise<unknown[] | "error"> {
  const list = await ctx.run([
    "item",
    "list",
    "--share-id",
    shareId,
    "--filter-type",
    "login",
    "--output",
    "json",
  ]);
  if (list.code !== 0) return "error";
  const listed = parseJson(list.stdout);
  return asArray(Array.isArray(listed) ? listed : asRecord(listed)?.items);
}

/** Reads one listed item after its urls matched; the viewed urls must match too. */
async function passViewedLogin(
  ctx: CliContext,
  shareId: string,
  item: unknown,
  pageHost: string,
): Promise<VaultLogin | "error" | undefined> {
  const itemRecord = asRecord(item);
  if (!itemRecord) return undefined;
  if (!matchesOrigin(hostsOf(passLoginFields(itemRecord).urls), pageHost)) return undefined;
  const itemId = textOf(itemRecord.id ?? itemRecord.item_id);
  const viewed = await ctx.run([
    "item",
    "view",
    "--share-id",
    shareId,
    "--item-id",
    itemId,
    "--output",
    "json",
  ]);
  if (viewed.code !== 0) return "error";
  const full = asRecord(parseJson(viewed.stdout));
  if (!full) return undefined;
  const fields = passLoginFields(full);
  if (!fields.password) return undefined;
  const urls = fields.urls.length ? fields.urls : passLoginFields(itemRecord).urls;
  if (!matchesOrigin(hostsOf(urls), pageHost)) return undefined;
  ctx.secrets.push(fields.password);
  return {
    id: itemId,
    name: fields.title,
    username: fields.username,
    password: fields.password,
    hasTotp: false,
  };
}

const LOOKUPS: Record<
  VaultCliId,
  (ctx: CliContext, url: string, pageHost: string) => Promise<VaultLogin[] | "locked" | "error">
> = {
  op: (ctx, _url, pageHost) => lookupOp(ctx, pageHost),
  bw: (ctx, url, pageHost) => lookupBw(ctx, url, pageHost),
  "pass-cli": (ctx, _url, pageHost) => lookupPassCli(ctx, pageHost),
};

/**
 * Tries the configured CLIs in order against the tab's real URL. The first CLI
 * with a login for this exact origin (and account, when one was asked for)
 * wins. Absent, locked and failing CLIs are skipped silently; the caller maps
 * every non-found outcome back to the ordinary no-saved-login answer.
 */
export async function lookupVaultLogin(
  url: string,
  account: string | undefined,
  options: VaultLookupOptions = {},
): Promise<VaultLookup> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? defaultRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pageHost = hostOf(url);
  if (!pageHost) return { status: "unavailable", reason: "error" };
  const configured = parseVaultCliConfig(env);
  if (!configured.length) return { status: "off" };
  let last: VaultLookup = { status: "no-match", provider: "" };
  for (const cli of configured) {
    last = await tryVaultCli(cli, url, pageHost, account, env, runner, timeoutMs);
    if (last.status === "found") return last;
  }
  return last;
}

/** One CLI attempt: absent, locked, failing, no match, or the logins found. */
async function tryVaultCli(
  cli: VaultCliId,
  url: string,
  pageHost: string,
  account: string | undefined,
  env: Record<string, string | undefined>,
  runner: VaultRunner,
  timeoutMs: number,
): Promise<VaultLookup> {
  const file = findOnPath(cli, env.PATH);
  if (!file) return { status: "unavailable", reason: "absent" };
  const ctx: CliContext = {
    file,
    secrets: [],
    run: (args) => runner(file, args, { timeoutMs, env }),
  };
  let found: VaultLogin[] | "locked" | "error";
  try {
    found = await LOOKUPS[cli](ctx, url, pageHost);
  } catch {
    // A runner failure (missing binary raced, timeout kill): never surface
    // its message; it may quote CLI output. Generic error only.
    return { status: "unavailable", reason: "error" };
  }
  if (found === "locked") return { status: "unavailable", reason: "locked" };
  if (found === "error") return { status: "unavailable", reason: "error" };
  const logins = forAccount(found, account);
  if (!logins.length) return { status: "no-match", provider: `vault:${cli}` };
  return { status: "found", provider: `vault:${cli}`, logins };
}

function forAccount(logins: readonly VaultLogin[], account: string | undefined): VaultLogin[] {
  const wanted = account?.trim().toLowerCase();
  if (!wanted) return [...logins];
  return logins.filter((login) => (login.username || login.name).trim().toLowerCase() === wanted);
}

/** A generic, secret-free explanation for a non-found lookup, for the answer's detail. */
export function vaultMissDetail(lookup: VaultLookup): string | undefined {
  if (lookup.status === "found" || lookup.status === "off") return undefined;
  if (lookup.status === "no-match")
    return scrubVaultText("the local vault has no login for this site");
  if (lookup.reason === "absent")
    return scrubVaultText("the configured local vault CLI is not installed");
  if (lookup.reason === "locked") return scrubVaultText("the local vault is locked");
  return scrubVaultText("the local vault CLI could not be read");
}
