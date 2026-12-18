// Profile scoping and request-state checks for remote-view: a token or one-tap request is bound
// to exact browser profile ids/names; a mismatch, offline profile, changed page or disallowed
// profile fails closed and never falls back to another profile.
import type { RemoteViewConfig } from "./remote-view-config.js";
import type { RemoteViewPrincipal } from "./remote-view-auth.js";
import type { RemoteViewHubDeps } from "./remote-view-types.js";
import { RemoteViewError } from "./remote-view-types.js";
import type { RemoteViewRecord } from "./remote-view-store.js";

export function profileAllowed(
  allowed: readonly string[],
  profileId: string,
  profileName?: string,
): boolean {
  if (!profileId && !profileName) return false;
  return allowed.some(
    (entry) =>
      entry === profileId || entry === profileName || (profileId && profileId.startsWith(entry)),
  );
}

function requireTokenProfile(
  principal: Pick<RemoteViewPrincipal, "profiles">,
  profileId: string,
  profileName?: string,
): void {
  if (principal.profiles && !profileAllowed(principal.profiles, profileId, profileName))
    throw new RemoteViewError(403, "profile is not allowed for this token");
}

export function assertTokenProfileAllowed(
  principal: Pick<RemoteViewPrincipal, "profiles" | "tabs">,
  input: { tabId?: number; browser?: string },
  allTabs: readonly { tabId: number; browser?: string; profile?: string }[],
  tabs: readonly { tabId: number; browser?: string; profile?: string }[],
  selected: { tabId: number; browser?: string; profile?: string } | undefined,
): void {
  if (input.browser) requireTokenProfile(principal, input.browser, input.browser);
  if (principal.profiles && allTabs.length && !tabs.length)
    throw new RemoteViewError(403, "profile is not allowed for this token");
  if (!selected && requestedTabInOtherProfile(principal, input, allTabs))
    throw new RemoteViewError(403, "profile is not allowed for this token");
  if (!selected) throw new RemoteViewError(404, "no drivable tab available");
  if (principal.tabs && !principal.tabs.includes(selected.tabId))
    throw new RemoteViewError(403, "tab is not allowed for this token");
  requireTokenProfile(principal, selected.browser ?? "", selected.profile);
}

function requestedTabInOtherProfile(
  principal: Pick<RemoteViewPrincipal, "profiles">,
  input: { tabId?: number },
  allTabs: readonly { tabId: number }[],
): boolean {
  if (!principal.profiles || input.tabId === undefined) return false;
  return allTabs.some((tab) => tab.tabId === input.tabId);
}

export function originOf(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export function safePageUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 2048);
  } catch {
    return "";
  }
}

export async function requestPrincipalFor(
  deps: Pick<RemoteViewHubDeps, "resolveTarget" | "listTabs" | "hostName">,
  config: Pick<RemoteViewConfig, "allowedProfiles">,
  record: Pick<
    RemoteViewRecord,
    | "requestId"
    | "tabId"
    | "profile"
    | "profileName"
    | "host"
    | "kind"
    | "expectedUrl"
    | "expectedOrigin"
  >,
): Promise<RemoteViewPrincipal> {
  if (record.host && deps.hostName && record.host !== deps.hostName)
    throw new RemoteViewError(
      403,
      `HOST_MISMATCH: request belongs to host ${record.host}, not ${deps.hostName}`,
    );
  if (
    config.allowedProfiles.length &&
    !profileAllowed(config.allowedProfiles, record.profile, record.profileName)
  )
    throw new RemoteViewError(403, "profile is not allowed for remote view");
  let resolved;
  try {
    resolved = await deps.resolveTarget(record.tabId, record.profile);
  } catch {
    throw new RemoteViewError(503, "the request's browser profile is offline or its tab is gone");
  }
  if (resolved.target.clientInstanceId !== record.profile)
    throw new RemoteViewError(403, "profile mismatch for this request");
  const tab = deps.listTabs(record.profile).find((item) => item.tabId === record.tabId);
  if (!tab) throw new RemoteViewError(503, "the request's tab is gone");
  assertExpectedState(tab.url, record.expectedUrl, record.expectedOrigin, record.kind);
  return {
    kind: "bearer",
    scopes: new Set(["view", "control"]),
    tabs: [record.tabId],
    profiles: [record.profile],
    subject: `request:${record.requestId}`,
    tokenId: `request:${record.requestId}`,
  };
}

function assertExpectedState(
  currentUrl: string,
  expectedUrl: string | undefined,
  expectedOrigin: string | undefined,
  kind?: string,
): void {
  const currentOrigin = originOf(currentUrl);
  const wantedOrigin = expectedOrigin ?? originOf(expectedUrl ?? "");
  if (wantedOrigin && currentOrigin && currentOrigin !== wantedOrigin)
    throw new RemoteViewError(409, "expected page state changed");
  // Auth flows legitimately land on another path on the same site; only a different page
  // state on other handoff kinds fails closed at open time.
  if (kind === "auth") return;
  if (expectedUrl && currentUrl && safePageUrl(currentUrl) !== expectedUrl)
    throw new RemoteViewError(409, "expected page state changed");
}
