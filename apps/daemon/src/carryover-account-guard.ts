// Pre-export active-account guard for scoped carryover: the source Chrome must show the
// requested account as its currently active account, not a sibling left over from a switcher.
// Unknown or unreadable observations fail closed: no state may leave the source profile.
import type { BrowserControlService } from "./browser-control-service.js";
import { CarryoverError } from "./carryover-errors.js";
import type { CarryoverScope } from "./site-carryover-scope.js";
import { observeSiteAccount } from "./site-account-observer.js";

export interface SourceAccountObserver {
  (input: { site: string; account: string; profile: string; tabId?: number }): Promise<
    | {
        account?: string | undefined;
        signedIn?: boolean | "unknown" | undefined;
        evidence?: string[] | undefined;
      }
    | undefined
  >;
}

function normalizedAccount(value: string): string {
  return value.trim().toLowerCase().replace(/^@/, "");
}

function unverifiable(account: string): CarryoverError {
  return new CarryoverError(
    "CARRYOVER_SOURCE_ACCOUNT_MISMATCH",
    `The active account on the source Chrome could not be verified. Switch to ${account} in Chrome first, then retry.`,
  );
}

export async function assertSourceAccountMatches(
  deps: {
    browser: BrowserControlService;
    directory: string;
    observeSource?: SourceAccountObserver | undefined;
  },
  scope: CarryoverScope,
  account: string,
  profile: string,
  tabId: number | undefined,
): Promise<void> {
  let observed;
  const input = {
    site: scope.host,
    account,
    profile,
    ...(tabId !== undefined ? { tabId } : {}),
  };
  try {
    observed = deps.observeSource
      ? await deps.observeSource(input)
      : await observeSiteAccount(deps.browser, deps.directory, input);
  } catch {
    // The observation failed, so nothing about the source account is proven: zero transfer.
    throw unverifiable(account);
  }
  const active = observed?.account?.trim();
  if (!active || observed?.signedIn === false) throw unverifiable(account);
  if (normalizedAccount(active) === normalizedAccount(account)) return;
  throw new CarryoverError(
    "CARRYOVER_SOURCE_ACCOUNT_MISMATCH",
    `Currently active on source Chrome: ${active}. Switch to ${account} in Chrome first, then click Approve.`,
  );
}
