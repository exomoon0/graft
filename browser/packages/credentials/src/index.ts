import { hostOf } from "./match.js";
import {
  ChallengeMethodMemory,
  isChallengeMethod,
  type ChallengeMethod,
} from "./challenge-methods.js";
import type { VaultMethod } from "./store.js";
import { lookupVaultLogin, vaultMissDetail, type VaultLookupOptions } from "./vault-cli.js";

export { hostOf, sameSite } from "./match.js";
export {
  lookupVaultLogin,
  parseVaultCliConfig,
  scrubVaultText,
  vaultMissDetail,
  VAULT_CLI_ENV,
  VAULT_CLIS,
  type VaultCliId,
  type VaultLogin,
  type VaultLookup,
  type VaultLookupOptions,
  type VaultRunner,
} from "./vault-cli.js";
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
  | {
      credential: "save";
      url: string;
      username: string;
      password: string;
      name?: string;
      source?: "agent" | "user";
      linkedFrom?: string;
    }
  | { credential: "manager"; url: string }
  | { credential: "methods"; url: string }
  | { credential: "challenge-method"; url: string }
  | { credential: "save-challenge-method"; url: string; method: ChallengeMethod };

export type CredentialError = "NO_SAVED_LOGIN";

export interface LoginAnswer {
  provider: string | null;
  error?: CredentialError;
  detail?: string;
  logins: { id: string; name: string; username: string; password: string; hasTotp: boolean }[];
}

const KINDS = new Set([
  "login",
  "totp",
  "save",
  "manager",
  "methods",
  "challenge-method",
  "save-challenge-method",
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
  | { method: ChallengeMethod | null };

export async function handleCredentialRequest(
  request: CredentialRequest,
  directory: string,
  /** The named Chrome profile the sign-in runs in. */
  browser?: string,
  vault?: VaultLookupOptions,
): Promise<CredentialAnswer> {
  if (!hostOf(request.url)) throw new Error("INVALID_TARGET: sign-in needs an http(s) page");
  switch (request.credential) {
    case "login":
      return loginAnswer(request, vault);
    case "manager":
      return { provider: null };
    case "totp":
      return { code: null };
    case "save":
      // Never kept by Graft: Chrome's own save prompt is the way to keep a new login.
      return { saved: false, provider: null };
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
    default:
      return { provider: null, error: "NO_SAVED_LOGIN", logins: [] };
  }
}

/**
 * Opt-in local vault CLIs first (off unless GRAFT_VAULT_CLI names one);
 * otherwise the answer is the long-standing no-saved-login, and the engine's
 * own saved-login path (extension suggestion, then the browser's saved login,
 * then a human hand-off) runs exactly as before.
 */
async function loginAnswer(
  request: Extract<CredentialRequest, { credential: "login" }>,
  vault?: VaultLookupOptions,
): Promise<CredentialAnswer> {
  const found = await lookupVaultLogin(request.url, request.account, vault).catch(() => ({
    status: "unavailable" as const,
    reason: "error" as const,
  }));
  if (found.status === "found") return { provider: found.provider, logins: found.logins };
  const detail = vaultMissDetail(found);
  return {
    provider: null,
    error: "NO_SAVED_LOGIN",
    logins: [],
    ...(detail ? { detail } : {}),
  };
}
