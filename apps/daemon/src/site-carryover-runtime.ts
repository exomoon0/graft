// The live browser adapter refuses transfer until single-account isolation can
// be proven. Manual sign-in can still use an exact-tab hand-off.
import { randomUUID } from "node:crypto";
import type { CarryoverFallbackReason, CarryoverObserved, CarryoverSummary } from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { pin } from "./core-browsers.js";
import { CarryoverError } from "./carryover-errors.js";
import { sessionChatId } from "./site-browser.js";
import type { CarryoverScope } from "./site-carryover-scope.js";
import type { SessionBundle } from "./session-bundle.js";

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
  }): Promise<CarryoverLiveHandoffOutput>;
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

export function createCarryoverRuntime(
  browser: BrowserControlService,
  directory: string,
): CarryoverRuntime {
  return {
    async exportScoped() {
      throw new CarryoverError(
        "UNSUPPORTED_CARRYOVER",
        "single-account isolation cannot be verified; use a separate profile and the private sign-in hand-off",
      );
    },
    async importScoped(input) {
      input.revalidate?.();
      throw new CarryoverError(
        "UNSUPPORTED_CARRYOVER",
        "single-account isolation cannot be verified; use the private sign-in hand-off",
      );
    },
    async fallbackLiveHandoff(input) {
      const requestPath = `/remote-view/requests/${input.requestId}`;
      try {
        const profileId = await resolveProfile(browser, directory, input.profile);
        const tabId = input.tabId;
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
