// Opt-in sticky `no-body-no-cookie` CDP deny profile for untrusted or least-privilege sessions.
// Once enabled on a tab (or globally), it blocks high-sensitivity domains (Fetch, Tracing, IO,
// Security), response/request bodies, cookie reads/writes, and internal browser/extension targets,
// and cannot be downgraded back to "none" during that session.

export type CdpDenyProfile = "none" | "no-body-no-cookie";

const DENIED_DOMAINS = new Set(["Fetch", "Tracing", "IO", "Security"]);

const DENIED_METHODS = new Set([
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.getResponseBodyForInterception",
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Page.getResourceContent",
]);

const INTERNAL_SCHEME_RE = /^(?:chrome|chrome-extension|devtools|edge|chrome-untrusted):/i;

let globalProfile: CdpDenyProfile = "none";
const tabProfiles = new Map<number, CdpDenyProfile>();

/**
 * Enables a sticky CDP deny profile globally or for a single tab. Attempting to downgrade an
 * active `no-body-no-cookie` profile back to `none` throws because the restriction is monotonic.
 */
export function enableStickyCdpDenyProfile(profile: CdpDenyProfile, tabId?: number): void {
  const current = tabId === undefined ? globalProfile : (tabProfiles.get(tabId) ?? globalProfile);
  if (current === "no-body-no-cookie" && profile === "none") {
    throw new Error("CDP_DENY_STICKY: cannot downgrade active no-body-no-cookie CDP deny profile");
  }
  if (tabId === undefined) {
    globalProfile = profile;
  } else {
    tabProfiles.set(tabId, profile);
  }
}

/** Returns the effective CDP deny profile for a tab (or globally when omitted). */
export function activeCdpDenyProfile(tabId?: number): CdpDenyProfile {
  if (globalProfile === "no-body-no-cookie") return "no-body-no-cookie";
  if (tabId !== undefined && tabProfiles.get(tabId) === "no-body-no-cookie") {
    return "no-body-no-cookie";
  }
  return "none";
}

/** Clears tab-scoped profile entry when a tab is closed. */
export function clearTabCdpDenyProfile(tabId: number): void {
  tabProfiles.delete(tabId);
}

/** Resets all deny profiles (intended for unit tests only). */
export function resetCdpDenyProfilesForTests(): void {
  globalProfile = "none";
  tabProfiles.clear();
}

/**
 * Returns a refusal message when `method`/`params` are blocked by the given (or active) CDP deny
 * profile, or undefined when allowed.
 */
export function refusedByCdpDenyProfile(
  method: string,
  params: Record<string, unknown> = {},
  profile: CdpDenyProfile = activeCdpDenyProfile(),
): string | undefined {
  if (profile !== "no-body-no-cookie") return undefined;
  const domain = method.split(".")[0] ?? "";
  if (DENIED_DOMAINS.has(domain)) {
    return `CDP_DENY_PROFILE: ${method} is blocked by the no-body-no-cookie profile`;
  }
  if (DENIED_METHODS.has(method)) {
    return `CDP_DENY_PROFILE: ${method} is blocked by the no-body-no-cookie profile`;
  }
  if (
    method === "Page.navigate" ||
    method === "Target.createTarget" ||
    method === "Target.attachToTarget"
  ) {
    const rawUrl = String(params.url ?? params.targetUrl ?? "").trim();
    if (rawUrl && INTERNAL_SCHEME_RE.test(rawUrl)) {
      return `CDP_DENY_PROFILE: ${method} to internal/extension target (${rawUrl.split(":")[0]}:) is blocked`;
    }
  }
  return undefined;
}
