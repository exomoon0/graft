// Pure paired-source selection: pick one unambiguous paired Chrome profile for a site from
// bounded presence candidates, matching the local source selection rules.
export interface PairedSourceTab {
  tabId: number;
  url?: string;
  site: string;
  active?: boolean | undefined;
}

export interface PairedSourceCandidate {
  deviceId: string;
  hostName: string;
  profileId: string;
  profileName?: string;
  tabs: PairedSourceTab[];
  siteTabs: PairedSourceTab[];
}

export interface PairedSourceSelection {
  deviceId: string;
  hostName: string;
  profileId: string;
  profileName?: string;
  tabId: number;
  siteTabId?: number;
}

function matchesProfile(candidate: PairedSourceCandidate, wanted: string): boolean {
  return (
    candidate.profileId === wanted ||
    candidate.profileId.startsWith(wanted) ||
    candidate.profileName === wanted
  );
}

function pickFromRequested(matches: PairedSourceCandidate[]): PairedSourceCandidate | undefined {
  if (matches.length === 1) return matches[0];
  const withSite = matches.filter((item) => item.siteTabs.length > 0);
  return withSite.length === 1 ? withSite[0] : undefined;
}

function pickFromAll(matches: PairedSourceCandidate[]): PairedSourceCandidate | undefined {
  const withSite = matches.filter((item) => item.siteTabs.length > 0);
  if (withSite.length === 1) return withSite[0];
  if (withSite.length === 0) return matches.length === 1 ? matches[0] : undefined;
  const active = withSite.filter((item) => item.siteTabs.some((tab) => tab.active === true));
  return active.length === 1 ? active[0] : undefined;
}

function selectionOf(candidate: PairedSourceCandidate): PairedSourceSelection | undefined {
  const siteTab = candidate.siteTabs.length === 1 ? candidate.siteTabs[0] : undefined;
  const tabId = siteTab?.tabId ?? candidate.tabs[0]?.tabId;
  if (tabId === undefined) return undefined;
  return {
    deviceId: candidate.deviceId,
    hostName: candidate.hostName,
    profileId: candidate.profileId,
    ...(candidate.profileName ? { profileName: candidate.profileName } : {}),
    tabId,
    ...(siteTab ? { siteTabId: siteTab.tabId } : {}),
  };
}

export function selectPairedSource(
  candidates: PairedSourceCandidate[],
  requestedProfile?: string,
): PairedSourceSelection | undefined {
  const wanted = requestedProfile?.trim();
  const matches = wanted ? candidates.filter((item) => matchesProfile(item, wanted)) : candidates;
  if (!matches.length) return undefined;
  const selected = wanted ? pickFromRequested(matches) : pickFromAll(matches);
  return selected ? selectionOf(selected) : undefined;
}
