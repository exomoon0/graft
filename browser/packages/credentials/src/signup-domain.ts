// Upfront signup-domain pinning: before a sign-up flow leaves the site (Continue with Google,
// Okta, a SAML hop), the site's registrable domain is pinned for this browser profile. While a
// pin is fresh, a vault login is served only on pages of the pinned registrable domain, so an
// external identity page (accounts.google.com) can never be handed — or overwrite — the saved
// domain. The pin holds no secret, expires after SIGNUP_PIN_TTL_MS, and can be cleared at once.
// One fresh pin per profile at a time: a sign-up is one flow, and a second pin replaces the first.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hostOf, registrableDomainOf } from "./match.js";
import { profileKey, writeIndex } from "./store.js";

export interface SignupDomainPin {
  profile: string;
  /** The exact host the pin was taken on (www-stripped). */
  host: string;
  /** The registrable domain the pin binds (eTLD+1); the host's own value when it has none. */
  registrableDomain: string;
  pinnedAt: number;
  expiresAt: number;
}

export const SIGNUP_PIN_TTL_MS = 15 * 60_000;
const INDEX = "signup-domains.json";

export interface PinOptions {
  browser?: string | undefined;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
}

/** Pins the registrable domain of a signup page (URL or host) for this profile. */
export async function pinSignupDomain(
  directory: string,
  site: string,
  options: PinOptions = {},
): Promise<SignupDomainPin> {
  const host = hostOf(site);
  if (!host) throw new Error(`Not a site: ${site}`);
  const now = options.now?.() ?? Date.now();
  const pin: SignupDomainPin = {
    profile: profileKey(options.browser),
    host,
    registrableDomain: registrableDomainOf(host) ?? host,
    pinnedAt: now,
    expiresAt: now + (options.ttlMs ?? SIGNUP_PIN_TTL_MS),
  };
  const rest = (await readPins(directory)).filter((entry) => entry.profile !== pin.profile);
  await writeIndex(directory, INDEX, { version: 1, pins: [...rest, pin] });
  return pin;
}

/** The profile's fresh pin, when one is in force. */
export async function activeSignupPin(
  directory: string,
  options: PinOptions = {},
): Promise<SignupDomainPin | undefined> {
  const now = options.now?.() ?? Date.now();
  const profile = profileKey(options.browser);
  return (await readPins(directory)).find(
    (entry) => entry.profile === profile && entry.expiresAt > now,
  );
}

/**
 * Whether a page may receive a vault login while a pin is fresh: true with no pin, or when the
 * page's registrable domain is the pinned one. SSO and IdP pages fail this by construction.
 */
export async function signupDomainAllows(
  directory: string,
  url: string,
  options: PinOptions = {},
): Promise<boolean> {
  const pin = await activeSignupPin(directory, options);
  if (!pin) return true;
  const host = hostOf(url);
  if (!host) return false;
  return (registrableDomainOf(host) ?? host) === pin.registrableDomain;
}

/** Clears the profile's pin (or every pin when no browser is named). True when one was cleared. */
export async function clearSignupDomainPin(
  directory: string,
  options: PinOptions = {},
): Promise<boolean> {
  const pins = await readPins(directory);
  const profile = options.browser === undefined ? undefined : profileKey(options.browser);
  const rest = profile === undefined ? [] : pins.filter((entry) => entry.profile !== profile);
  if (rest.length === pins.length) return false;
  await writeIndex(directory, INDEX, { version: 1, pins: rest });
  return true;
}

/** Every pin on file for a profile, fresh or expired, newest first. */
export async function listSignupDomainPins(
  directory: string,
  options: PinOptions = {},
): Promise<SignupDomainPin[]> {
  const profile = profileKey(options.browser);
  return (await readPins(directory))
    .filter((entry) => entry.profile === profile)
    .sort((left, right) => right.pinnedAt - left.pinnedAt);
}

async function readPins(directory: string): Promise<SignupDomainPin[]> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, INDEX), "utf8")) as { pins?: unknown };
    return Array.isArray(parsed.pins) ? parsed.pins.filter(isPin) : [];
  } catch {
    return [];
  }
}

function isPin(value: unknown): value is SignupDomainPin {
  const entry = value as Partial<SignupDomainPin> | null;
  return (
    typeof entry?.profile === "string" &&
    typeof entry.host === "string" &&
    typeof entry.registrableDomain === "string" &&
    typeof entry.pinnedAt === "number" &&
    typeof entry.expiresAt === "number"
  );
}
