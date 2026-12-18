// Runtime adapter for scoped site carryover: resolves the exact authorized profile + tab, runs
// CDP export/import without exposing values to browser_code or logs, observes the destination
// account truthfully, and starts a Layer 2 live hand-off when the site refuses carried cookies.
import { randomUUID } from "node:crypto";
import type { CarryoverFallbackReason, CarryoverObserved, CarryoverSummary } from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { targetIdentity } from "./browser-control-values.js";
import { pin } from "./core-browsers.js";
import { CarryoverError } from "./carryover-errors.js";
import { sessionChatId } from "./site-browser.js";
import { observeSiteAccount } from "./site-account-observer.js";
import { exportScopedCarryoverViaCdp, importScopedCarryoverViaCdp } from "./site-carryover-cdp.js";
import { dbscSignalFromCdpEvent } from "./site-carryover-outcome.js";
import { siteMatchesUrl, type CarryoverScope } from "./site-carryover-scope.js";
import type { SessionBundle } from "./session-bundle.js";
import type { BrowserTargetKey } from "@graft/protocol";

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
  }): Promise<CarryoverImportOutput>;
  fallbackLiveHandoff(input: {
    profile: string;
    tabId?: number;
    requestId: string;
    reason: CarryoverFallbackReason;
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

async function resolveTabTarget(
  browser: BrowserControlService,
  profileId: string,
  scope: CarryoverScope,
  tabId: number | undefined,
): Promise<ResolvedTab> {
  const tabs = browser.remoteViewLink().remoteViewTabs(profileId);
  const match =
    tabId !== undefined
      ? tabs.find((tab) => tab.tabId === tabId)
      : tabs.find((tab) => siteMatchesUrl(scope.host, tab.url));
  if (!match)
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      tabId !== undefined
        ? `tab ${tabId} is not open in the approved profile`
        : `no open tab for ${scope.site} in the approved profile`,
    );
  const resolved = await browser
    .remoteViewLink()
    .resolveHandoffTab(match.tabId, profileId)
    .catch(() => undefined);
  if (!resolved) throw new CarryoverError("CARRYOVER_TAB_NOT_FOUND", "the tab is not drivable");
  if (browser.tabHandoffs().gate.isPaused(targetIdentity(resolved.target)))
    throw new CarryoverError(
      "CARRYOVER_TAB_NOT_FOUND",
      "the tab is busy with a live hand-off; hand it back before carrying a session",
    );
  return { target: resolved.target, tabId: match.tabId, url: match.url };
}

function observedSubset(
  observed: Awaited<ReturnType<typeof observeSiteAccount>>,
): CarryoverObserved {
  return {
    signedIn: observed.signedIn,
    ...(observed.account ? { account: observed.account } : {}),
    ...(observed.accounts ? { accounts: observed.accounts } : {}),
    ...(observed.evidence ? { evidence: observed.evidence } : {}),
    ...(observed.observedAt ? { observedAt: observed.observedAt } : {}),
    ...(observed.challenge ? { challenge: observed.challenge } : {}),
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
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve();
    };
    const off = session.onEvent((clientId, tabId, method) => {
      if (
        clientId === target.clientInstanceId &&
        tabId === target.tabId &&
        method === "Page.loadEventFired"
      )
        finish();
    });
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
  });
}

export function createCarryoverRuntime(
  browser: BrowserControlService,
  directory: string,
): CarryoverRuntime {
  return {
    async exportScoped(input) {
      const profileId = await resolveProfile(browser, directory, input.profile);
      const tab = await resolveTabTarget(browser, profileId, input.scope, input.tabId);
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
    async importScoped(input) {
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
        const result = await importScopedCarryoverViaCdp(
          (method, params = {}) => session.send(method, params),
          input.bundle,
          { scope: input.scope, url: tab.url || input.scope.origin },
        );
        await load;
        const observed = await observeSiteAccount(browser, directory, {
          site: input.scope.host,
          ...(input.scope.account ? { account: input.scope.account } : {}),
          profile: profileId,
        });
        return {
          summary: result.summary,
          observed: observedSubset(observed),
          dbscDetected,
          reloaded: result.reloaded,
        };
      } finally {
        off();
        session.close();
      }
    },
    async fallbackLiveHandoff(input) {
      const requestPath = `/remote-view/requests/${input.requestId}`;
      try {
        const profileId = await resolveProfile(browser, directory, input.profile);
        const tabs = browser.remoteViewLink().remoteViewTabs(profileId);
        const tabId = input.tabId ?? tabs[0]?.tabId;
        if (tabId === undefined)
          return { requestPath, detail: "no target tab was available for a live hand-off" };
        const handle = await browser.tabHandoffs().start({ tabId, browser: profileId });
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
    },
  };
}
