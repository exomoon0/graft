// Destination tab/profile and paired-source discovery for the unified auth hand-off. Keeps
// target selection pure and testable; the service keeps the session, card and approval logic.
import { randomUUID } from "node:crypto";
import type { BrowserControlService } from "./browser-control-service.js";
import { observedBrowserIdentity } from "./browser-identity.js";
import { siteMatchesUrl } from "./site-carryover-scope.js";
import type { UnifiedHandoffStartInput } from "./unified-handoff-types.js";

export interface ResolvedDest {
  profile: string;
  profileName?: string;
  tabId: number;
  url: string;
}

export interface SourceSelection {
  profile?: string;
  profileName?: string;
  tabId?: number;
  siteTabId?: number;
  available: boolean;
  detail?: string;
  /** Set when the source Chrome is on a paired device reached over the encrypted P2P link. */
  deviceId?: string;
  hostName?: string;
}

interface ProfileCandidate {
  clientInstanceId: string;
  name?: string | undefined;
}

function profileMatches(profile: ProfileCandidate, wanted: string): boolean {
  const value = wanted.trim();
  return (
    profile.clientInstanceId === value ||
    profile.clientInstanceId.startsWith(value) ||
    (profile.name ?? "") === value
  );
}

export async function profileNameOf(
  directory: string,
  hostName: string,
  profileId: string,
): Promise<string | undefined> {
  const identity = await observedBrowserIdentity(directory, profileId, hostName).catch(
    () => undefined,
  );
  return identity?.profileName ?? undefined;
}

function connectedProfileIds(
  browser: BrowserControlService,
  tabs: { browser: string }[],
): string[] {
  const ids = new Set(tabs.map((tab) => tab.browser));
  if (typeof browser.connectedBrowsers === "function")
    for (const item of browser.connectedBrowsers()) ids.add(item.clientInstanceId);
  return [...ids];
}

async function resolveProfile(
  browser: BrowserControlService,
  directory: string,
  hostName: string,
  input: UnifiedHandoffStartInput,
  tabs: { tabId: number; browser: string }[],
): Promise<ProfileCandidate> {
  const candidates = await Promise.all(
    connectedProfileIds(browser, tabs).map(async (clientInstanceId) => ({
      clientInstanceId,
      name: await profileNameOf(directory, hostName, clientInstanceId),
    })),
  );
  const requested = input.browser?.trim();
  const tabProfiles =
    input.tabId === undefined
      ? []
      : tabs.filter((tab) => tab.tabId === input.tabId).map((tab) => tab.browser);
  if (tabProfiles.length > 1)
    throw new Error(`HANDOFF_TAB_AMBIGUOUS: tab ${input.tabId} is open in several browsers.`);
  const wanted = requested ?? tabProfiles[0];
  const matched = wanted ? candidates.filter((item) => profileMatches(item, wanted)) : candidates;
  if (wanted && matched.length !== 1)
    throw new Error(`HANDOFF_BROWSER_UNKNOWN: no connected browser matches ${wanted}.`);
  const profile = matched.length === 1 ? matched[0] : undefined;
  if (!profile) throw new Error("HANDOFF_BROWSER_AMBIGUOUS: pass a tab id or a browser name.");
  return profile;
}

export async function resolveDest(
  browser: BrowserControlService,
  directory: string,
  hostName: string,
  input: UnifiedHandoffStartInput,
  siteHost: string,
  origin: string,
): Promise<ResolvedDest> {
  const tabs = browser.remoteViewLink().remoteViewTabs();
  const profile = await resolveProfile(browser, directory, hostName, input, tabs);
  const profileTabs = tabs.filter((tab) => tab.browser === profile.clientInstanceId);
  const existing = findDestTab(profileTabs, input.tabId, siteHost);
  const tab = existing ?? (await openDestTab(browser, profile.clientInstanceId, origin, siteHost));
  const profileName = profile.name ?? undefined;
  return {
    profile: profile.clientInstanceId,
    ...(profileName ? { profileName } : {}),
    tabId: tab.tabId,
    url: tab.url,
  };
}

function findDestTab(
  tabs: { tabId: number; url: string; active?: boolean }[],
  tabId: number | undefined,
  siteHost: string,
): { tabId: number; url: string; active?: boolean } | undefined {
  if (tabId !== undefined) {
    const exact = tabs.find((tab) => tab.tabId === tabId);
    if (!exact) throw new Error(`HANDOFF_TAB_NOT_FOUND: tab ${tabId} is not open in that browser.`);
    if (!siteMatchesUrl(siteHost, exact.url))
      throw new Error(`HANDOFF_TAB_MISMATCH: tab ${tabId} is not on ${siteHost}.`);
    return exact;
  }
  const matches = tabs.filter((tab) => siteMatchesUrl(siteHost, tab.url));
  if (matches.length === 1) return matches[0];
  const active = matches.filter((tab) => tab.active === true);
  if (matches.length > 1 && active.length === 1) return active[0];
  if (matches.length > 1)
    throw new Error(
      `HANDOFF_TAB_AMBIGUOUS: several ${siteHost} tabs are open; pass the tab id to browser.handoff.`,
    );
  return undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function openDestTab(
  browser: BrowserControlService,
  profileId: string,
  origin: string,
  siteHost: string,
): Promise<{ tabId: number; url: string }> {
  if (!UUID.test(profileId) || typeof browser.execute !== "function")
    throw new Error(
      `HANDOFF_TAB_NOT_FOUND: open ${siteHost} in a tab first, then call browser.handoff({kind:"auth", site, account}).`,
    );
  const raw = await browser.execute(randomUUID(), `handoff-open-${randomUUID()}`, {
    steps: [
      {
        op: "openTab",
        clientInstanceId: profileId,
        url: origin,
        background: true,
        present: false,
        ownerTitle: "Graft hand-off",
        timeoutMs: 15_000,
      },
    ],
  });
  return openedTabFrom(raw, siteHost);
}

function openedTabFrom(raw: string, siteHost: string): { tabId: number; url: string } {
  let parsed:
    | {
        steps?: {
          result?: { kind?: string; tab?: { target?: { tabId?: number }; url?: string } };
        }[];
      }
    | undefined;
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    parsed = undefined;
  }
  const step = parsed?.steps?.[0];
  const tab = step?.result?.kind === "tab" ? step.result.tab : undefined;
  if (tab?.target?.tabId === undefined || !tab.url || !siteMatchesUrl(siteHost, tab.url))
    throw new Error(
      `HANDOFF_TAB_NOT_FOUND: could not open ${siteHost} in a tab; open it first and retry.`,
    );
  return { tabId: tab.target.tabId, url: tab.url };
}

interface SourceEntry {
  profile: string;
  tabs: { tabId: number }[];
  siteTabs: { tabId: number }[];
}

function sourceEntries(
  tabs: { tabId: number; url: string; browser: string }[],
  destProfile: string,
  siteHost: string,
): SourceEntry[] {
  const byProfile = new Map<string, typeof tabs>();
  for (const tab of tabs) {
    if (tab.browser === destProfile) continue;
    const list = byProfile.get(tab.browser) ?? [];
    list.push(tab);
    byProfile.set(tab.browser, list);
  }
  return [...byProfile.entries()].map(([profile, list]) => ({
    profile,
    tabs: list,
    siteTabs: list.filter((tab) => siteMatchesUrl(siteHost, tab.url)),
  }));
}

function pickSource(entries: SourceEntry[]): SourceEntry | undefined {
  const withSite = entries.filter((entry) => entry.siteTabs.length > 0);
  if (withSite.length === 1) return withSite[0];
  if (withSite.length > 1) return undefined;
  return entries.length === 1 ? entries[0] : undefined;
}

function selectSource(entries: SourceEntry[], requestedSource: string | undefined) {
  const wanted = requestedSource?.trim();
  if (wanted)
    return entries.find((entry) => entry.profile === wanted || entry.profile.startsWith(wanted));
  return pickSource(entries);
}

export function sourceFor(
  browser: BrowserControlService,
  destProfile: string,
  siteHost: string,
  requestedSource: string | undefined,
): SourceSelection {
  const tabs = browser.remoteViewLink().remoteViewTabs();
  const entries = sourceEntries(tabs, destProfile, siteHost);
  if (!entries.length)
    return { available: false, detail: "no other connected Chrome profile is paired" };
  const selected = selectSource(entries, requestedSource);
  if (!selected)
    return {
      available: false,
      detail: "the paired source browser could not be selected unambiguously",
    };
  const siteTab = selected.siteTabs.length === 1 ? selected.siteTabs[0] : undefined;
  const tabId = siteTab?.tabId ?? selected.tabs[0]?.tabId;
  if (tabId === undefined)
    return { available: false, detail: "the paired source has no drivable tab" };
  return {
    profile: selected.profile,
    available: true,
    tabId,
    ...(siteTab ? { siteTabId: siteTab.tabId } : {}),
  };
}
