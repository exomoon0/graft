// Paired-source operations shared by the pair link: bounded presence (profiles + open tab
// sites only, never cookies/history/bookmarks), truthful active-account observation, and the
// on-demand scoped carryover export that reuses the exact J29/J30/J31/J32 core-carryover path.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CarryoverExportResultSchema,
  PairedPresenceSchema,
  type PairedPresence,
  type PairedProfile,
  type PairedTab,
} from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { runCarryover, type CoreCarryoverDeps } from "./core-carryover.js";
import { observeSiteAccount } from "./site-account-observer.js";

export interface PairedSourceHostDeps {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  allowedProfiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

function safeTabUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().slice(0, 2048);
  } catch {
    return undefined;
  }
}

function siteOfUrl(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

async function readProfileNames(directory: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(
      await readFile(join(directory, "browser-names.json"), "utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>))
      if (typeof value === "string" && value) out[key] = value;
    return out;
  } catch {
    return {};
  }
}

/** Bounded paired-source presence: connected profiles and open http(s) tab sites only. */
export async function pairedPresenceFromBrowser(
  deps: Pick<PairedSourceHostDeps, "browser" | "directory" | "hostName" | "now">,
): Promise<PairedPresence> {
  const names = await readProfileNames(deps.directory);
  const tabs = deps.browser.remoteViewLink().remoteViewTabs();
  const connected =
    typeof deps.browser.connectedBrowsers === "function"
      ? deps.browser.connectedBrowsers().map((entry) => entry.clientInstanceId)
      : [];
  const profileIds = [...new Set([...connected, ...tabs.map((tab) => tab.browser)])].slice(0, 32);
  const profiles: PairedProfile[] = [];
  for (const profileId of profileIds) {
    const profileTabs: PairedTab[] = [];
    for (const tab of tabs.filter((item) => item.browser === profileId).slice(0, 256)) {
      const url = safeTabUrl(tab.url);
      if (!url) continue;
      const site = siteOfUrl(url);
      if (!site) continue;
      profileTabs.push({
        tabId: tab.tabId,
        url,
        site,
        ...(tab.active === true ? { active: true } : {}),
      });
    }
    const profileName = names[profileId];
    profiles.push({
      profileId,
      ...(profileName ? { profileName } : {}),
      tabs: profileTabs,
    });
  }
  return PairedPresenceSchema.parse({
    type: "presence",
    hostName: deps.hostName,
    profiles,
    sentAt: (deps.now ?? Date.now)(),
  });
}

export interface PairedSourceObservation {
  signedIn: boolean | "unknown";
  account?: string;
  accounts?: string[];
  evidence?: string[];
  observedAt?: string;
  challenge?: string;
}

/** Truthful active-account observation on the paired source profile; never reads cookies. */
export async function observePairedSource(
  deps: Pick<PairedSourceHostDeps, "browser" | "directory">,
  input: { site: string; account?: string; profile: string; tabId?: number },
): Promise<PairedSourceObservation> {
  const observed = await observeSiteAccount(deps.browser, deps.directory, {
    site: input.site,
    ...(input.account ? { account: input.account } : {}),
    profile: input.profile,
    ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
  });
  return {
    signedIn: observed.signedIn,
    ...(observed.account ? { account: observed.account } : {}),
    ...(observed.accounts ? { accounts: observed.accounts } : {}),
    ...(observed.evidence ? { evidence: observed.evidence } : {}),
    ...(observed.observedAt ? { observedAt: observed.observedAt } : {}),
    ...(observed.challenge ? { challenge: observed.challenge } : {}),
  };
}

export interface PairedSourceExportInput {
  approvalId?: string;
  sourceHost: string;
  sourceProfile: string;
  host: string;
  site: string;
  account: string;
  publicKey: string;
  binding: unknown;
  grant: string;
  tabId?: number;
}

/** Runs the existing scoped export path with the destination-minted human grant. */
export async function exportPairedSource(
  deps: PairedSourceHostDeps,
  input: PairedSourceExportInput,
): Promise<unknown> {
  const carryoverDeps: CoreCarryoverDeps = {
    browser: deps.browser,
    directory: deps.directory,
    hostName: deps.hostName,
    ...(deps.allowedProfiles ? { allowedProfiles: deps.allowedProfiles } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
  const result = await runCarryover(
    {
      kind: "core.carryover",
      requestId: randomUUID(),
      action: "export",
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      sourceHost: input.sourceHost,
      sourceProfile: input.sourceProfile,
      host: input.host,
      site: input.site,
      account: input.account,
      publicKey: input.publicKey,
      binding: input.binding as never,
      grant: input.grant,
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    },
    carryoverDeps,
  );
  return CarryoverExportResultSchema.parse(result);
}
