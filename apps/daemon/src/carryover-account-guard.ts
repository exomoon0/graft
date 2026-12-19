// Pre-export active-account guard for scoped carryover: the source Chrome must show the
// requested account as its currently active account, not a sibling left over from a switcher.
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
  try {
    const input = {
      site: scope.host,
      account,
      profile,
      ...(tabId !== undefined ? { tabId } : {}),
    };
    observed = deps.observeSource
      ? await deps.observeSource(input)
      : await observeSiteAccount(deps.browser, deps.directory, input);
  } catch {
    return;
  }
  const active = observed?.account?.trim();
  if (!active || normalizedAccount(active) === normalizedAccount(account)) return;
  throw new CarryoverError(
    "CARRYOVER_SOURCE_ACCOUNT_MISMATCH",
    `Currently active on source Chrome: ${active}. Switch to ${account} in Chrome first, then click Approve.`,
  );
}
