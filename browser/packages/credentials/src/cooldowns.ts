// Persisted per-domain cooldowns (cooldowns.json in the Graft data folder): after a paywall,
// CAPTCHA, identity check or throttle, later attempts on the same registrable domain route
// straight to a human instead of burning browser turns that only extend the block. Matching is
// by registrable domain (eTLD+1), so app.toolkit.co.uk follows toolkit.co.uk's cooldown while
// evil.co.uk never does. Entries hold no secret; the file is written 0600 like every other
// index in the data folder, and expired entries are pruned on read.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hostOf, registrableDomainOf } from "./match.js";
import { writeIndex } from "./store.js";

export type PortalCooldownKind =
  "CAPTCHA_REQUIRED" | "WAF_CHALLENGE" | "RATE_LIMITED" | "PROXY_ERROR" | "PAYWALL" | "ID_CHECK";

export const PORTAL_COOLDOWN_KINDS: readonly PortalCooldownKind[] = [
  "CAPTCHA_REQUIRED",
  "WAF_CHALLENGE",
  "RATE_LIMITED",
  "PROXY_ERROR",
  "PAYWALL",
  "ID_CHECK",
];

/** Default quiet periods per block kind; a caller may always ask for its own. */
export const DEFAULT_COOLDOWN_MS: Record<PortalCooldownKind, number> = {
  CAPTCHA_REQUIRED: 5 * 60_000,
  WAF_CHALLENGE: 2 * 60_000,
  RATE_LIMITED: 60_000,
  PROXY_ERROR: 15_000,
  PAYWALL: 10 * 60_000,
  ID_CHECK: 15 * 60_000,
};

const MAX_COOLDOWN_MS = 24 * 3_600_000;
const INDEX = "cooldowns.json";

export interface PortalCooldown {
  /** The registrable domain (eTLD+1) the cooldown binds; the exact host when it has none. */
  domain: string;
  /** The exact host that was blocked, for the record. */
  host: string;
  kind: PortalCooldownKind;
  reason: string;
  notedAt: number;
  /** Epoch ms when the domain may be tried again. */
  until: number;
}

export interface CooldownOptions {
  now?: () => number;
  ttlMs?: number;
}

function domainOf(value: string): string | undefined {
  const host = hostOf(value);
  return host ? (registrableDomainOf(host) ?? host) : undefined;
}

/** Starts a cooldown for a domain (URL or host). Returns the entry now in force. */
export async function notePortalCooldown(
  directory: string,
  site: string,
  kind: PortalCooldownKind,
  options: CooldownOptions & { reason?: string } = {},
): Promise<PortalCooldown> {
  const host = hostOf(site);
  const domain = domainOf(site);
  if (!host || !domain) throw new Error(`Not a site: ${site}`);
  if (!(PORTAL_COOLDOWN_KINDS as readonly string[]).includes(kind))
    throw new Error(`Unknown cooldown kind: ${String(kind)}`);
  const now = options.now?.() ?? Date.now();
  const ttl = Math.min(
    Math.max(Math.floor(options.ttlMs ?? DEFAULT_COOLDOWN_MS[kind]), 1),
    MAX_COOLDOWN_MS,
  );
  const entry: PortalCooldown = {
    domain,
    host,
    kind,
    reason: (options.reason ?? kind.toLowerCase().replace(/_/g, " ")).slice(0, 200),
    notedAt: now,
    until: now + ttl,
  };
  const rest = (await readCooldowns(directory)).filter(
    (item) => item.domain !== domain && item.until > now,
  );
  await writeIndex(directory, INDEX, { version: 1, cooldowns: [...rest, entry] });
  return entry;
}

/** The cooldown in force for a site's registrable domain, when one is. */
export async function activePortalCooldown(
  directory: string,
  site: string,
  options: CooldownOptions = {},
): Promise<PortalCooldown | undefined> {
  const domain = domainOf(site);
  if (!domain) return undefined;
  const now = options.now?.() ?? Date.now();
  return (await readCooldowns(directory)).find(
    (entry) => entry.domain === domain && entry.until > now,
  );
}

/** Milliseconds left on a site's cooldown; 0 when clear. */
export async function portalCooldownRemaining(
  directory: string,
  site: string,
  options: CooldownOptions = {},
): Promise<number> {
  const entry = await activePortalCooldown(directory, site, options);
  if (!entry) return 0;
  return Math.max(0, entry.until - (options.now?.() ?? Date.now()));
}

/** Every cooldown still in force, longest first. */
export async function listPortalCooldowns(
  directory: string,
  options: CooldownOptions = {},
): Promise<PortalCooldown[]> {
  const now = options.now?.() ?? Date.now();
  const all = await readCooldowns(directory);
  const live = all.filter((entry) => entry.until > now);
  if (live.length !== all.length)
    await writeIndex(directory, INDEX, { version: 1, cooldowns: live }).catch(() => undefined);
  return live.sort((left, right) => right.until - left.until);
}

/** Clears one domain's cooldown (or every cooldown when no site is named). True when cleared. */
export async function clearPortalCooldown(
  directory: string,
  site?: string,
  options: CooldownOptions = {},
): Promise<boolean> {
  const all = await readCooldowns(directory);
  if (!all.length) return false;
  const domain = site === undefined ? undefined : domainOf(site);
  const rest = domain === undefined ? [] : all.filter((entry) => entry.domain !== domain);
  if (rest.length === all.length) return false;
  await writeIndex(directory, INDEX, { version: 1, cooldowns: rest });
  return true;
}

async function readCooldowns(directory: string): Promise<PortalCooldown[]> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, INDEX), "utf8")) as {
      cooldowns?: unknown;
    };
    return Array.isArray(parsed.cooldowns) ? parsed.cooldowns.filter(isCooldown) : [];
  } catch {
    return [];
  }
}

function isCooldown(value: unknown): value is PortalCooldown {
  const entry = value as Partial<PortalCooldown> | null;
  return (
    typeof entry?.domain === "string" &&
    typeof entry.host === "string" &&
    (PORTAL_COOLDOWN_KINDS as readonly string[]).includes(entry.kind as string) &&
    typeof entry.reason === "string" &&
    typeof entry.notedAt === "number" &&
    typeof entry.until === "number"
  );
}
