import { SessionMap } from "./native-session-map.js";

// Lockout avoidance for vault-CLI sign-ins: a login the site refused is never
// filled again on the same tab. Repeating a wrong password only risks the
// account, so once the outcome comes back refused, the next bu.signIn() for
// the same vault login on this tab stops before typing anything and hands the
// decision back. Only vault logins (provider "vault:<cli>") are guarded; every
// other sign-in path keeps its long-standing behaviour. The guard keeps the
// site, provider and username only, never the password, and expires with the
// tab session like the other per-tab sign-in state.

export interface RefusedVaultLogin {
  provider: string;
  site: string;
  account: string;
  at: number;
}

const REFUSED_MS = 15 * 60_000;
const refused = new SessionMap<RefusedVaultLogin>("graft-vault-signin-refused");

/** True for logins that came from the opt-in local vault CLI bridge. */
export function isVaultProvider(provider: string | undefined): boolean {
  return Boolean(provider?.startsWith("vault:"));
}

export function refusedKey(provider: string, site: string, account: string): string {
  return `${provider}\n${site}\n${account.trim().toLowerCase()}`;
}

/** Whether this exact vault login was already refused on this tab. */
export function vaultLoginRefused(
  tabId: number,
  provider: string | undefined,
  site: string,
  account: string | undefined,
  now = Date.now(),
): boolean {
  if (!isVaultProvider(provider) || !account) return false;
  const prior = refused.get(tabId);
  return Boolean(
    prior &&
    now - prior.at <= REFUSED_MS &&
    refusedKey(prior.provider, prior.site, prior.account) ===
      refusedKey(provider as string, site, account),
  );
}

/** Records that the site refused this vault login, so it is not filled twice. */
export function noteVaultLoginRefused(
  tabId: number,
  provider: string | undefined,
  site: string,
  account: string | undefined,
): void {
  if (!isVaultProvider(provider) || !account) return;
  refused.set(tabId, {
    provider: provider as string,
    site,
    account,
    at: Date.now(),
  });
}

/** Settles once refusals kept before a service-worker restart are back. */
export async function vaultRefusalsReady(): Promise<void> {
  await refused.ready;
}

export const VAULT_REFUSED_DETAIL =
  "that vault login was already refused on this page, so it was not filled again; finish the sign-in by hand or fix the vault entry, then try once more";
