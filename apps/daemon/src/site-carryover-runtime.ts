// Runtime adapter for scoped site carryover: resolves the exact authorized profile + tab, runs
// scoped CDP export/import without exposing values to browser_code or logs, observes the
// destination account truthfully, verifies destination isolation, and starts a Layer 2 HTTPS
// live hand-off only when the site refuses carried cookies and a public base is reachable.
import { randomUUID } from "node:crypto";
import type {
  BrowserTargetKey,
  CarryoverFallbackReason,
  CarryoverObserved,
  CarryoverSummary,
} from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { targetIdentity } from "./browser-control-values.js";
import { pin } from "./core-browsers.js";
import { CarryoverError } from "./carryover-errors.js";
import { assertSourceAccountMatches } from "./carryover-account-guard.js";
import { sessionChatId } from "./site-browser.js";
import { clipEvidenceList, observeSiteAccount } from "./site-account-observer.js";
import { exportScopedCarryoverViaCdp, importScopedCarryoverViaCdp } from "./site-carryover-cdp.js";
import {
  destinationSwitcherArtifacts,
  destinationSwitcherStorageArtifacts,
} from "./site-carryover-isolation.js";
import { dbscSignalFromCdpEvent } from "./site-carryover-outcome.js";
import { siteMatchesUrl, type CarryoverScope } from "./site-carryover-scope.js";
import type { SessionBundle, SessionCookie } from "./session-bundle.js";

export interface CarryoverExportOutput {
  bundle: SessionBundle;
  summary: CarryoverSummary;
  skippedCookies: number;
  skippedOrigins: number;
  warnings: string[];
}

export interface CarryoverImportOutput {
  summary: CarryoverSummary;
  observed: CarryoverObserved;
  dbscDetected: boolean;
  reloaded: "navigate" | "reload";
}

export interface CarryoverLiveHandoffOutput {
  url?: string;
  handoffId?: string;
  expiresAt?: number;
  requestPath?: string;
  detail?: string;
}

export interface CarryoverRuntime {
  exportScoped(input: {
    scope: CarryoverScope;
    profile: string;
    tabId?: number;
  }): Promise<CarryoverExportOutput>;
  importScoped(input: {
    scope: CarryoverScope;
    profile: string;
    tabId?: number;
    bundle: SessionBundle;
    revalidate?: () => void;
  }): Promise<CarryoverImportOutput>;
  fallbackLiveHandoff(input: {
    profile: string;
    tabId?: number;
    requestId: string;
    reason: CarryoverFallbackReason;
    /** Approved account the waiting auth request expects; binds the relay lease on handback. */
    account?: string;
  }): Promise<CarryoverLiveHandoffOutput>;
}

interface ResolvedTab {
  target: BrowserTargetKey;
  tabId: number;
  url: string;
}

async function resolveProfile(
  browser: BrowserControlService,
  directory: string,
  profile: string,
): Promise<string> {
  const chatId = sessionChatId("carryover", randomUUID());
  try {
    await pin(browser, directory, chatId, profile);
  } catch (error) {
    throw new CarryoverError(
      "CARRYOVER_PROFILE_OFFLINE",
      error instanceof Error ? error.message : "the browser profile is not connected",
    );
  }
  const id = browser.browserOf(chatId);
  if (!id)
    throw new CarryoverError(
      "CARRYOVER_PROFILE_OFFLINE",
      `browser profile ${profile} is not connected`,
    );
  return id;
}

function chooseSourceTab(
  tabs: { tabId: number; url: string; active?: boolean }[],
  siteHost: string,
): { tabId: number; url: string; active?: boolean } | undefined {
  const matching = tabs.filter((tab) => siteMatchesUrl(siteHost, tab.url));
  if (matching.length === 1) return matching[0];
  const active = matching.filter((tab) => tab.active === true);
  if (matching.length > 1 && active.length === 1) return active[0];
  if (matching.length === 0 && tabs.length === 1) return tabs[0];
  return undefined;
}

async function resolveExportTabTarget(
  browser: BrowserControlService,
  profileId: string,
  scope: CarryoverScope,
  tabId: number | undefined,
): Promise<ResolvedTab> {
  if (tabId !== undefined) return resolveTabTarget(browser, profileId, scope, tabId);
  const tabs = browser
    .remoteViewLink()
    .remoteViewTabs(profileId)
    .filter((tab) => tab.browser === profileId);
  const chosen = chooseSourceTab(tabs, scope.host);
  if (!chosen)
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      `no unambiguous open tab for ${scope.host} in the approved source profile; open the site or pass --source-tab <tabId>`,
    );
  return resolveTabTarget(browser, profileId, scope, chosen.tabId);
}

async function resolveTabTarget(
  browser: BrowserControlService,
  profileId: string,
  scope: CarryoverScope,
  tabId: number | undefined,
): Promise<ResolvedTab> {
  if (tabId === undefined)
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      "no exact target tab id was approved for this carryover",
    );
  const tabs = browser.remoteViewLink().remoteViewTabs(profileId);
  const match = tabs.find((tab) => tab.tabId === tabId && tab.browser === profileId);
  if (!match)
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      `tab ${tabId} is not open in the approved profile`,
    );
  const resolved = await browser
    .remoteViewLink()
    .resolveHandoffTab(match.tabId, profileId)
    .catch(() => undefined);
  if (!resolved) throw new CarryoverError("CARRYOVER_TAB_NOT_FOUND", "the tab is not drivable");
  if (resolved.target.clientInstanceId !== profileId || resolved.target.tabId !== match.tabId)
    throw new CarryoverError("CARRYOVER_TAB_NOT_FOUND", "the exact target tab is not available");
  if (browser.tabHandoffs().gate.isPaused(targetIdentity(resolved.target)))
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      "the tab is busy with a live hand-off; hand it back before carrying a session",
    );
  return { target: resolved.target, tabId: match.tabId, url: match.url };
}

function observedSubset(
  observed: Awaited<ReturnType<typeof observeSiteAccount>>,
  isolationEvidence?: string,
): CarryoverObserved {
  const evidence = clipEvidenceList([
    ...(observed.evidence ?? []),
    ...(isolationEvidence ? [isolationEvidence] : []),
  ]);
  return {
    signedIn: observed.signedIn,
    ...(observed.document ? { document: observed.document } : {}),
    ...(observed.account ? { account: observed.account } : {}),
    ...(observed.accounts ? { accounts: observed.accounts } : {}),
    ...(observed.observedAt ? { observedAt: observed.observedAt } : {}),
    ...(observed.challenge ? { challenge: observed.challenge } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

type EventListener = (
  clientInstanceId: string,
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  sessionId?: unknown,
) => void;

function waitForPageLoad(
  session: { onEvent: (handler: EventListener) => () => void },
  target: BrowserTargetKey,
  timeoutMs = 3000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (committed: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve(committed);
    };
    const off = session.onEvent((clientId, tabId, method) => {
      if (
        clientId === target.clientInstanceId &&
        tabId === target.tabId &&
        method === "Page.loadEventFired"
      )
        finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

/** The target's committed document epoch (its main frame loaderId), or undefined when unreadable. */
async function committedDocumentEpoch(session: {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): Promise<string | undefined> {
  const frame = record(record(record(await session.send("Page.getFrameTree", {})).frameTree).frame);
  const loaderId = frame.loaderId;
  return typeof loaderId === "string" && loaderId ? loaderId : undefined;
}

function mapDestinationCookies(response: unknown): SessionCookie[] {
  const raw = (response as { cookies?: unknown })?.cookies;
  if (!Array.isArray(raw)) return [];
  const cookies: SessionCookie[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const cookie = item as Record<string, unknown>;
    if (
      typeof cookie.name !== "string" ||
      typeof cookie.value !== "string" ||
      typeof cookie.domain !== "string"
    )
      continue;
    cookies.push({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: typeof cookie.path === "string" ? cookie.path : "/",
    });
  }
  return cookies;
}

interface DestinationOriginStorage {
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

function storageEntryMap(response: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const rows = (response as { entries?: unknown })?.entries;
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const [key, value] = row;
    if (typeof key === "string" && typeof value === "string") out[key] = value;
  }
  return out;
}

async function inspectDestinationIsolation(
  session: { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> },
  scope: CarryoverScope,
): Promise<string | undefined> {
  let cookies: SessionCookie[];
  try {
    const response = await session.send("Network.getCookies", { urls: scope.origins });
    cookies = mapDestinationCookies(response);
  } catch {
    return "isolation-unverified: destination cookie jar could not be inspected";
  }
  const cookieArtifacts = destinationSwitcherArtifacts(cookies);
  if (cookieArtifacts.length)
    return `isolation-unverified: multi-account switcher artifacts present (${cookieArtifacts.join(", ")})`;
  const origins: DestinationOriginStorage[] = [];
  const emptyOrigins: string[] = [];
  const failedInspection: string[] = [];
  await session.send("DOMStorage.enable", {}).catch(() => undefined);
  for (const origin of scope.origins) {
    const entry: DestinationOriginStorage = {
      origin,
      localStorage: {},
      sessionStorage: {},
    };
    for (const [isLocalStorage, kind] of [
      [true, "localStorage"],
      [false, "sessionStorage"],
    ] as const) {
      try {
        const response = await session.send("DOMStorage.getDOMStorageItems", {
          storageId: { securityOrigin: origin, isLocalStorage },
        });
        entry[kind] = storageEntryMap(response);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // Only a legitimate uninitialized/empty origin (no storage created yet on the site) is
        // treated as empty. Missing/disabled inspection capability (e.g. "DOMStorage is not
        // enabled") must fail closed so unknown destination isolation never reports verified.
        if (/(?:storage not found|cannot find storage|no storage for)/i.test(detail)) {
          emptyOrigins.push(`${origin}:${kind}`);
        } else {
          failedInspection.push(`${origin}:${kind} (${detail})`);
        }
      }
    }
    origins.push(entry);
  }
  const storageArtifacts = destinationSwitcherStorageArtifacts(origins);
  if (storageArtifacts.length)
    return `isolation-unverified: multi-account switcher artifacts present (${storageArtifacts.join(", ")})`;
  if (failedInspection.length)
    return `isolation-unverified: destination DOMStorage inspection failed for ${failedInspection.join(", ")}`;
  if (emptyOrigins.length)
    return `isolation-storage-empty: destination DOMStorage empty/uninitialized for ${emptyOrigins.join(", ")}`;
  return undefined;
}

function reachableHttpsHandoffUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && /\/handoff\/[A-Za-z0-9_-]{1,200}$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

type ImportScopedInput = Parameters<CarryoverRuntime["importScoped"]>[0];
type FallbackHandoffInput = Parameters<CarryoverRuntime["fallbackLiveHandoff"]>[0];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function reloadEpochProblems(
  baseline: string | undefined,
  target: BrowserTargetKey,
  observed: Awaited<ReturnType<typeof observeSiteAccount>>,
): string[] {
  if (!baseline) return [];
  const document = observed.document;
  if (!document)
    return ["isolation-unverified: the destination document was not observed after reload"];
  const problems: string[] = [];
  if (document.tabId !== target.tabId)
    problems.push(
      "isolation-unverified: the post-reload observation left the approved destination tab",
    );
  if (document.navigationEpoch === baseline)
    problems.push(
      "isolation-unverified: the destination document epoch did not change after reload",
    );
  return problems;
}

async function verifyDestinationReload(
  session: {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    onEvent: (handler: EventListener) => () => void;
  },
  target: BrowserTargetKey,
  input: ImportScopedInput,
  observeDestination: () => Promise<Awaited<ReturnType<typeof observeSiteAccount>>>,
  initialObserved: Awaited<ReturnType<typeof observeSiteAccount>>,
  initialIsolation: string | undefined,
): Promise<{
  observed: Awaited<ReturnType<typeof observeSiteAccount>>;
  evidence?: string;
}> {
  let finalObserved = initialObserved;
  let finalIsolation = initialIsolation;
  const problems: string[] = [];
  // The baseline document epoch is captured before reload: verification requires a distinct new
  // committed document epoch on the same target, never the pre-reload document observed again.
  const baseline =
    (await committedDocumentEpoch(session).catch(() => undefined)) ??
    initialObserved.document?.navigationEpoch;
  if (!baseline)
    problems.push(
      "isolation-unverified: the destination document epoch could not be read before reload",
    );
  let committed = false;
  try {
    const reloadLoad = waitForPageLoad(session, target);
    await session.send("Page.reload", {});
    committed = await reloadLoad;
  } catch {
    problems.push("isolation-unverified: destination reload verification failed");
  }
  if (!committed)
    problems.push("isolation-unverified: the destination reload did not commit a new document");
  input.revalidate?.();
  try {
    finalObserved = await observeDestination();
    finalIsolation = await inspectDestinationIsolation(session, input.scope);
  } catch {
    problems.push("isolation-unverified: destination post-reload verification failed");
  }
  problems.push(...reloadEpochProblems(baseline, target, finalObserved));
  const evidence = [initialIsolation, finalIsolation, ...problems]
    .filter((item): item is string => Boolean(item))
    .join(" · ");
  return { observed: finalObserved, ...(evidence ? { evidence } : {}) };
}

async function importScopedForRuntime(
  browser: BrowserControlService,
  directory: string,
  input: ImportScopedInput,
): Promise<CarryoverImportOutput> {
  input.revalidate?.();
  const profileId = await resolveProfile(browser, directory, input.profile);
  const tab = await resolveTabTarget(browser, profileId, input.scope, input.tabId);
  const session = browser.remoteViewLink().cdpSession(tab.target);
  let dbscDetected = false;
  const off = session.onEvent((clientId, tabId, method, params) => {
    if (clientId !== tab.target.clientInstanceId || tabId !== tab.target.tabId) return;
    if (dbscSignalFromCdpEvent(method, params)) dbscDetected = true;
  });
  try {
    await session.send("Network.enable", {}).catch(() => undefined);
    const load = waitForPageLoad(session, tab.target);
    input.revalidate?.();
    const result = await importScopedCarryoverViaCdp(
      (method, params = {}) => session.send(method, params),
      input.bundle,
      {
        scope: input.scope,
        url: siteMatchesUrl(input.scope.host, tab.url) ? tab.url : input.scope.origin,
      },
    );
    await load;
    input.revalidate?.();
    const observeDestination = () =>
      observeSiteAccount(browser, directory, {
        site: input.scope.host,
        ...(input.scope.account ? { account: input.scope.account } : {}),
        profile: profileId,
        tabId: tab.tabId,
      });
    const initialObserved = await observeDestination();
    const initialIsolation = await inspectDestinationIsolation(session, input.scope);
    const verified = await verifyDestinationReload(
      session,
      tab.target,
      input,
      observeDestination,
      initialObserved,
      initialIsolation,
    );
    return {
      summary: result.summary,
      observed: observedSubset(verified.observed, verified.evidence),
      dbscDetected,
      reloaded: result.reloaded,
    };
  } finally {
    off();
    session.close();
  }
}

async function fallbackHandoffForRuntime(
  browser: BrowserControlService,
  directory: string,
  input: FallbackHandoffInput,
): Promise<CarryoverLiveHandoffOutput> {
  const requestPath = `/remote-view/requests/${input.requestId}`;
  try {
    const profileId = await resolveProfile(browser, directory, input.profile);
    const tabId = input.tabId;
    if (tabId === undefined)
      return {
        requestPath,
        detail:
          "no exact target tab was available for a live hand-off; open the request on the destination host",
      };
    const tabs = browser.remoteViewLink().remoteViewTabs(profileId);
    if (!tabs.some((tab) => tab.tabId === tabId && tab.browser === profileId))
      return {
        requestPath,
        detail: `tab ${tabId} is no longer open in the approved profile; open ${requestPath} on the destination host`,
      };
    const handle = await browser.tabHandoffs().start({
      tabId,
      browser: profileId,
      request: {
        id: input.requestId,
        kind: "auth",
        ...(input.account ? { expectedAccount: input.account } : {}),
      },
    });
    if (!reachableHttpsHandoffUrl(handle.url)) {
      browser.tabHandoffs().stop(handle.id);
      return {
        requestPath,
        detail:
          "no reachable HTTPS hand-off link is configured; set GRAFT_HANDOFF_PUBLIC_URL on the destination host and retry, or sign in via the private hand-off page",
      };
    }
    return {
      url: handle.url,
      handoffId: handle.id,
      expiresAt: handle.expiresAt,
      requestPath,
    };
  } catch (error) {
    return {
      requestPath,
      detail: error instanceof Error ? error.message : "live hand-off could not start",
    };
  }
}

export function createCarryoverRuntime(
  browser: BrowserControlService,
  directory: string,
): CarryoverRuntime {
  return {
    async exportScoped(input) {
      const profileId = await resolveProfile(browser, directory, input.profile);
      const tab = await resolveExportTabTarget(browser, profileId, input.scope, input.tabId);
      // A fresh active-account match on the source profile is required immediately before any
      // state leaves it; mismatch or unknown fails closed with zero transfer (J30).
      await assertSourceAccountMatches(
        { browser, directory },
        input.scope,
        input.scope.account ?? "",
        profileId,
        tab.tabId,
      );
      const session = browser.remoteViewLink().cdpSession(tab.target);
      try {
        const result = await exportScopedCarryoverViaCdp(
          (method, params = {}) => session.send(method, params),
          input.scope,
        );
        return {
          bundle: result.bundle,
          summary: result.summary,
          skippedCookies: result.skippedCookies,
          skippedOrigins: result.skippedOrigins,
          warnings: result.warnings,
        };
      } finally {
        session.close();
      }
    },
    importScoped: (input) => importScopedForRuntime(browser, directory, input),
    fallbackLiveHandoff: (input) => fallbackHandoffForRuntime(browser, directory, input),
  };
}
