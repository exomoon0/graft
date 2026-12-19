// Single-account isolation checks for scoped site carryover. Origin/domain filtering cannot
// prove account separation on a profile that holds switchable sibling accounts, so detection
// and extraction are explicit and fail closed whenever isolation cannot be independently
// verified. Only the known separable switcher artifact (X `auth_multi` beside active
// `auth_token`/`ct0`) is stripped; everything else requires a clean profile or live hand-off.
import { exactActiveAccount, type CarryoverObserved } from "@graft/protocol";
import { CarryoverError } from "./carryover-errors.js";
import { filterCarryoverBundle, type CarryoverScope } from "./site-carryover-scope.js";
import type { SessionBundle, SessionCookie } from "./session-bundle.js";

const SWITCHER_NAME =
  /^(?:auth[_-]?multi|multi[_-]?account|account[_-]?switcher|switch[_-]?account|account[_-]?list|accounts[_-]?list|session[_-]?multi|multi[_-]?session)$/i;
const SWITCHER_KEY =
  /(?:^|[_-])(?:auth[_-]?multi|multi[_-]?account|account[_-]?(?:switch|list)|switch[_-]?account|accounts?[_-]?list)(?:$|[_-])|twitter_accounts|x_accounts/i;
const HANDLE = /@[a-z0-9_]{1,15}/gi;

export interface CarryoverIsolationPlan {
  bundle: SessionBundle;
  mode: "single-account" | "stripped-switcher";
  strippedArtifacts: string[];
  siblingAccounts: string[];
}

export interface DestinationIsolationResult {
  ok: boolean;
  reason?: string;
}

function cookieName(cookie: SessionCookie): string {
  return cookie.name.trim();
}

function isSwitcherCookieName(name: string): boolean {
  return SWITCHER_NAME.test(name);
}

function isSwitcherStorageKey(key: string): boolean {
  return SWITCHER_NAME.test(key) || SWITCHER_KEY.test(key);
}

function normalizeAccount(value: string): string {
  return value.trim().toLowerCase();
}

function accountLikeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim();
  if (!token || token.length > 200) return undefined;
  if (/^@[a-z0-9_]{1,15}$/i.test(token)) return token.toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token)) return token.toLowerCase();
  return undefined;
}

function collectJsonEntry(key: string, item: unknown, out: Set<string>, depth: number): void {
  if (/^(accounts?|users?|handles?|screens?|profiles?)$/i.test(key)) {
    collectJsonAccounts(item, out, depth + 1);
    return;
  }
  const account = accountLikeString(item);
  if (account) {
    out.add(account);
    return;
  }
  if (/^@[a-z0-9_]{1,15}$/i.test(key) && typeof item === "object" && item !== null) {
    out.add(key.toLowerCase());
    return;
  }
  collectJsonAccounts(item, out, depth + 1);
}

function collectJsonAccounts(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || out.size > 40) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      const account = accountLikeString(item);
      if (account) out.add(account);
      else collectJsonAccounts(item, out, depth + 1);
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    collectJsonEntry(key, item, out, depth);
}

function accountsInValue(value: string): string[] {
  const found = new Set<string>();
  for (const match of value.matchAll(HANDLE)) {
    if (match[0]) found.add(match[0].toLowerCase());
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      collectJsonAccounts(JSON.parse(trimmed) as unknown, found);
    } catch {
      // Not JSON: fall through to delimiter-based account extraction.
    }
  }
  if (found.size === 0 && /[|,;\s]/.test(trimmed)) {
    const parts = trimmed
      .split(/[|,;\s]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const accountParts = parts.filter(
      (part) => /^@[a-z0-9_]{1,15}$/i.test(part) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(part),
    );
    if (accountParts.length >= 2) for (const part of accountParts) found.add(part.toLowerCase());
  }
  return [...found];
}

function hasMultipleOpaqueAccounts(value: string): boolean {
  const accounts = accountsInValue(value);
  return accounts.length >= 2;
}

interface SwitcherArtifactSets {
  cookieNames: Set<string>;
  storageKeys: Set<string>;
  siblings: Set<string>;
  opaqueMulti: boolean;
}

function collectCookieArtifacts(bundle: SessionBundle, found: SwitcherArtifactSets): void {
  for (const cookie of bundle.cookies) {
    const name = cookieName(cookie);
    const named = isSwitcherCookieName(name);
    if (!named && !hasMultipleOpaqueAccounts(cookie.value)) continue;
    found.cookieNames.add(name);
    if (isSwitcherArtifactValue(cookie.value)) {
      for (const account of accountsInValue(cookie.value)) found.siblings.add(account);
    }
    if (!named) found.opaqueMulti = true;
  }
}

function collectStorageArtifacts(bundle: SessionBundle, found: SwitcherArtifactSets): void {
  for (const origin of bundle.origins) {
    for (const storage of [origin.localStorage, origin.sessionStorage]) {
      for (const [key, value] of Object.entries(storage)) {
        const named = isSwitcherStorageKey(key);
        if (!named && !hasMultipleOpaqueAccounts(value)) continue;
        found.storageKeys.add(key);
        for (const account of accountsInValue(value)) found.siblings.add(account);
        if (!named) found.opaqueMulti = true;
      }
    }
  }
}

function switcherArtifacts(bundle: SessionBundle): {
  cookieNames: string[];
  storageKeys: string[];
  siblings: string[];
  opaqueMulti: boolean;
} {
  const found: SwitcherArtifactSets = {
    cookieNames: new Set(),
    storageKeys: new Set(),
    siblings: new Set(),
    opaqueMulti: false,
  };
  collectCookieArtifacts(bundle, found);
  collectStorageArtifacts(bundle, found);
  return {
    cookieNames: [...found.cookieNames],
    storageKeys: [...found.storageKeys],
    siblings: [...found.siblings],
    opaqueMulti: found.opaqueMulti,
  };
}

function isSwitcherArtifactValue(value: string): boolean {
  return accountsInValue(value).length > 0;
}

function activeXCredentialCookies(bundle: SessionBundle): { authToken: number; ct0: number } {
  let authToken = 0;
  let ct0 = 0;
  for (const cookie of bundle.cookies) {
    const name = cookieName(cookie).toLowerCase();
    if (name === "auth_token") authToken += 1;
    if (name === "ct0") ct0 += 1;
  }
  return { authToken, ct0 };
}

function stripArtifacts(
  bundle: SessionBundle,
  cookieNames: readonly string[],
  storageKeys: readonly string[],
): SessionBundle {
  const cookieSet = new Set(cookieNames.map((name) => name.toLowerCase()));
  const keySet = new Set(storageKeys);
  return {
    ...bundle,
    cookies: bundle.cookies.filter((cookie) => !cookieSet.has(cookieName(cookie).toLowerCase())),
    origins: bundle.origins.map((origin) => {
      const localStorage: Record<string, string> = {};
      const sessionStorage: Record<string, string> = {};
      for (const [key, value] of Object.entries(origin.localStorage))
        if (!keySet.has(key)) localStorage[key] = value;
      for (const [key, value] of Object.entries(origin.sessionStorage))
        if (!keySet.has(key)) sessionStorage[key] = value;
      return { origin: origin.origin, localStorage, sessionStorage };
    }),
  };
}

function isolationError(detail: string): CarryoverError {
  return new CarryoverError(
    "CARRYOVER_ISOLATION_UNVERIFIED",
    `${detail}; use a separate Chrome profile or the HTTPS /handoff private sign-in hand-off instead`,
  );
}

/**
 * Inspects the scoped source bundle for switchable multi-account artifacts. Returns either an
 * untouched single-account bundle or a bundle with only the known separable switcher artifact
 * stripped. Unknown or inseparable shared jars fail closed before any transfer.
 */
export function planSingleAccountExtraction(
  input: unknown,
  scope: CarryoverScope,
  expectedAccount: string,
): CarryoverIsolationPlan {
  const filtered = filterCarryoverBundle(input, scope).bundle;
  const artifacts = switcherArtifacts(filtered);
  const artifactNames = [...artifacts.cookieNames, ...artifacts.storageKeys];
  if (artifactNames.length === 0) {
    return {
      bundle: filtered,
      mode: "single-account",
      strippedArtifacts: [],
      siblingAccounts: [],
    };
  }
  const onlyKnownXSwitcher =
    !artifacts.opaqueMulti &&
    artifacts.cookieNames.every((name) => name.toLowerCase() === "auth_multi") &&
    artifacts.storageKeys.every((key) => isSwitcherStorageKey(key) && /auth_multi/i.test(key));
  const active = activeXCredentialCookies(filtered);
  const siblingAccounts = artifacts.siblings.filter(
    (account) => normalizeAccount(account) !== normalizeAccount(expectedAccount),
  );
  if (onlyKnownXSwitcher && active.authToken > 0 && active.ct0 > 0) {
    const stripped = stripArtifacts(filtered, artifacts.cookieNames, artifacts.storageKeys);
    return {
      bundle: stripped,
      mode: "stripped-switcher",
      strippedArtifacts: artifactNames,
      siblingAccounts,
    };
  }
  throw isolationError(
    `multi-account switcher artifacts (${artifactNames.join(", ")}) share an inseparable server-side cookie jar`,
  );
}

/** Destination observation must show only the expected active account and no sibling access. */
export function destinationIsolationVerified(
  observed: CarryoverObserved | undefined,
  expectedAccount: string,
): DestinationIsolationResult {
  if (!observed) return { ok: false, reason: "destination observation is unavailable" };
  const evidence = (observed.evidence ?? []).join(" ").toLowerCase();
  if (
    evidence.includes("isolation-unverified") ||
    evidence.includes("sibling account") ||
    evidence.includes("multi-account switcher")
  )
    return { ok: false, reason: "destination reported a reachable sibling account or switcher" };
  if (!exactActiveAccount(observed, expectedAccount))
    return { ok: false, reason: "active account does not match the approved account" };
  const wanted = normalizeAccount(expectedAccount);
  if (observed.accounts?.length) {
    const unique = new Set(observed.accounts.map((account) => normalizeAccount(account)));
    if ([...unique].some((account) => account !== wanted))
      return { ok: false, reason: "a sibling account remains reachable on the destination" };
  }
  return { ok: true };
}

/** True when an observation has a positive exact active account and no sibling account list. */
export function verifyOnlyAccountReachable(
  observed: CarryoverObserved | undefined,
  expectedAccount: string,
): boolean {
  return destinationIsolationVerified(observed, expectedAccount).ok;
}

export function isSwitcherArtifactPresent(bundle: SessionBundle): boolean {
  const artifacts = switcherArtifacts(bundle);
  return artifacts.cookieNames.length > 0 || artifacts.storageKeys.length > 0;
}

export function switcherSiblingAccounts(bundle: SessionBundle): string[] {
  return switcherArtifacts(bundle).siblings;
}

/** Switcher artifact cookie names present in a destination cookie jar. */
export function destinationSwitcherArtifacts(cookies: readonly SessionCookie[]): string[] {
  const names = new Set<string>();
  for (const cookie of cookies) {
    const name = cookieName(cookie);
    if (isSwitcherCookieName(name) || hasMultipleOpaqueAccounts(cookie.value)) names.add(name);
  }
  return [...names];
}

/** Switcher artifact storage keys present in destination origin storage. */
export function destinationSwitcherStorageArtifacts(
  origins: readonly {
    origin: string;
    localStorage: Record<string, string>;
    sessionStorage: Record<string, string>;
  }[],
): string[] {
  const names = new Set<string>();
  for (const origin of origins) {
    for (const [kind, storage] of [
      ["localStorage", origin.localStorage],
      ["sessionStorage", origin.sessionStorage],
    ] as const) {
      for (const [key, value] of Object.entries(storage)) {
        if (isSwitcherStorageKey(key) || hasMultipleOpaqueAccounts(value))
          names.add(`${origin.origin}:${kind}:${key}`);
      }
    }
  }
  return [...names];
}
