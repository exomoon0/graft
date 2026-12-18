import { hostOf } from "./match.js";
import {
  ChallengeMethodMemory,
  isChallengeMethod,
  type ChallengeMethod,
} from "./challenge-methods.js";
import type { VaultMethod } from "./store.js";
import { clearSignupDomainPin, pinSignupDomain, signupDomainAllows } from "./signup-domain.js";
import { captureSecret } from "./secret-vault.js";
import { verifyKey, type VerifyKeyResult } from "./verify-key.js";
import {
  PORTAL_COOLDOWN_KINDS,
  activePortalCooldown,
  clearPortalCooldown,
  listPortalCooldowns,
  notePortalCooldown,
  portalCooldownRemaining,
  type PortalCooldown,
  type PortalCooldownKind,
} from "./cooldowns.js";

export { hostOf, registrableDomainOf, sameSite } from "./match.js";
export * from "./signup-domain.js";
export * from "./secret-vault.js";
export * from "./verify-key.js";
export * from "./otp-poll.js";
export * from "./cooldowns.js";
export { scrubVaultText } from "./redact.js";
export * from "./store.js";
export * from "./challenge-methods.js";

// What the browser engine asks the machine for while it signs the agent in.
//
// Graft keeps no passwords, one-time-code seeds or mailbox credentials. A password form is filled
// by Chrome's own password manager (provider "chrome"), a mailed code or link is read from the
// user's already signed-in webmail tab, and anything else is handed to the user. The only thing
// kept here is which second-step method the user picked on a site (no secret).

export type CredentialRequest =
  | { credential: "login"; url: string; account?: string; turn?: string }
  | { credential: "totp"; url: string; id: string }
  | { credential: "manager"; url: string }
  | { credential: "methods"; url: string }
  | { credential: "challenge-method"; url: string }
  | { credential: "save-challenge-method"; url: string; method: ChallengeMethod }
  | { credential: "pin-signup-domain"; url: string }
  | { credential: "clear-signup-pin"; url: string }
  | { credential: "capture-secret"; url: string; secret: string; name?: string; handle?: string }
  | { credential: "verify-key"; url: string; handle: string }
  | {
      credential: "cooldown-note";
      url: string;
      kind: PortalCooldownKind;
      reason?: string;
      ttlMs?: number;
    }
  | { credential: "cooldown-list"; url: string }
  | { credential: "cooldown-clear"; url: string }
  | { credential: "cooldown-check"; url: string };

/** Host-bound dependencies a caller (the daemon) may inject; tests fake the transport. */
export interface CredentialDeps {
  fetchImpl?: typeof fetch;
  resolveSecret?: (handle: string) => string | undefined;
}

export type CredentialError = "NO_SAVED_LOGIN";

export interface LoginAnswer {
  provider: string | null;
  error?: CredentialError;
  detail?: string;
}

const KINDS = new Set([
  "login",
  "totp",
  "manager",
  "methods",
  "challenge-method",
  "save-challenge-method",
  "pin-signup-domain",
  "clear-signup-pin",
  "capture-secret",
  "verify-key",
  "cooldown-note",
  "cooldown-list",
  "cooldown-clear",
  "cooldown-check",
]);

export function isCredentialRequest(value: unknown): value is CredentialRequest {
  const request = value as { credential?: unknown; url?: unknown } | null;
  return KINDS.has(String(request?.credential)) && typeof request?.url === "string";
}

export type CredentialAnswer =
  | LoginAnswer
  | { code: string | null }
  | { saved: boolean; provider: string | null }
  | { provider: string | null }
  | { methods: VaultMethod[] }
  | { method: ChallengeMethod | null }
  | { pinned: false }
  | { pinned: true; host: string; registrableDomain: string; expiresAt: number }
  | { captured: boolean; handle?: string; host?: string; registrableDomain?: string }
  | VerifyKeyResult
  | { cooldown: PortalCooldown }
  | { cooldowns: PortalCooldown[] }
  | { cooldown: PortalCooldown | null; remainingMs: number }
  | { cleared: boolean };

export async function handleCredentialRequest(
  request: CredentialRequest,
  directory: string,
  /** The named Chrome profile the sign-in runs in. */
  browser?: string,
  deps: CredentialDeps = {},
): Promise<CredentialAnswer> {
  if (!hostOf(request.url)) throw new Error("INVALID_TARGET: sign-in needs an http(s) page");
  switch (request.credential) {
    case "login":
      return {
        provider: null,
        error: "NO_SAVED_LOGIN",
        ...((await signupDomainAllows(directory, request.url, { browser }))
          ? {}
          : { detail: "a signup domain is pinned for this profile; this page is outside it" }),
      };
    case "manager":
      return { provider: null };
    case "totp":
      return { code: null };
    case "methods":
      return { methods: [] };
    case "challenge-method":
      return {
        method:
          (await new ChallengeMethodMemory(directory)
            .preferred(request.url, undefined, browser)
            .catch(() => undefined)) ?? null,
      };
    case "save-challenge-method":
      if (!isChallengeMethod(request.method)) return { saved: false, provider: null };
      await new ChallengeMethodMemory(directory).remember(request.url, request.method, browser);
      return { saved: true, provider: null };
    case "pin-signup-domain": {
      const pin = await pinSignupDomain(directory, request.url, { browser });
      return {
        pinned: true,
        host: pin.host,
        registrableDomain: pin.registrableDomain,
        expiresAt: pin.expiresAt,
      };
    }
    case "clear-signup-pin":
      await clearSignupDomainPin(directory, { browser });
      return { pinned: false };
    case "capture-secret": {
      // The value arrives from the engine host and stays in the daemon-side vault: the answer
      // carries only the handle and the site it is bound to.
      if (!request.secret) return { captured: false };
      const ref = captureSecret({
        url: request.url,
        value: request.secret,
        ...(request.name ? { name: request.name } : {}),
        ...(request.handle ? { handle: request.handle } : {}),
      });
      return {
        captured: true,
        handle: ref.handle,
        host: ref.host,
        registrableDomain: ref.registrableDomain,
      };
    }
    case "verify-key":
      return verifyKey(request.handle, request.url, {
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.resolveSecret ? { resolveSecret: deps.resolveSecret } : {}),
      });
    case "cooldown-note":
      if (!(PORTAL_COOLDOWN_KINDS as readonly string[]).includes(request.kind))
        return { cleared: false };
      return {
        cooldown: await notePortalCooldown(directory, request.url, request.kind, {
          ...(request.reason ? { reason: request.reason } : {}),
          ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
        }),
      };
    case "cooldown-list":
      return { cooldowns: await listPortalCooldowns(directory) };
    case "cooldown-clear":
      return { cleared: await clearPortalCooldown(directory, request.url) };
    case "cooldown-check":
      return {
        cooldown: (await activePortalCooldown(directory, request.url)) ?? null,
        remainingMs: await portalCooldownRemaining(directory, request.url),
      };
    default:
      return { provider: null, error: "NO_SAVED_LOGIN" };
  }
}
