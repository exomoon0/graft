// Truthful outcome evaluation for scoped carryover: success requires an observed account match.
// DBSC, 2FA challenges, rejected cookies and unknown observations all fall back to Layer 2.
import {
  exactActiveAccount,
  type CarryoverFallbackReason,
  type CarryoverObserved,
  type CarryoverOutcome,
} from "@graft/protocol";
import { destinationIsolationVerified } from "./site-carryover-isolation.js";

export interface CarryoverVerification {
  outcome: CarryoverOutcome;
  reason?: CarryoverFallbackReason;
  verifiedAccount?: string;
}

const TWO_FACTOR_PATTERN =
  /\b(two[- ]?(factor|step)|2fa|verification code|enter the code|one[- ]time code|authenticator|security code|security key|passkey|verify your identity|confirm your identity|we sent a code)\b/i;

export function challengeFromText(text: string): "two-factor" | undefined {
  return TWO_FACTOR_PATTERN.test(text) ? "two-factor" : undefined;
}

/** Detects Device Bound Session Credentials signals from CDP response headers. */
export function dbscSignalFromHeaders(headers: Record<string, unknown> | undefined): boolean {
  if (!headers) return false;
  for (const key of Object.keys(headers))
    if (/^sec-session-/i.test(key) || /^device-bound-session/i.test(key)) return true;
  return false;
}

export function dbscSignalFromCdpEvent(method: string, params: Record<string, unknown>): boolean {
  if (method !== "Network.responseReceived") return false;
  const response = params.response as Record<string, unknown> | undefined;
  const headers = response?.headers as Record<string, unknown> | undefined;
  return dbscSignalFromHeaders(headers);
}

function twoFactorObserved(observed: CarryoverObserved): boolean {
  if (observed.challenge?.toLowerCase().includes("two-factor")) return true;
  const evidence = (observed.evidence ?? []).join(" ");
  return Boolean(challengeFromText(evidence));
}

function rejectedCookies(observed: CarryoverObserved): boolean {
  const evidence = (observed.evidence ?? []).join(" ").toLowerCase();
  return evidence.includes("sign-in form") || evidence.includes("readiness: login");
}

function unverifiedObservation(observed: CarryoverObserved): CarryoverVerification {
  if (rejectedCookies(observed)) return { outcome: "fallback", reason: "cookies-rejected" };
  return {
    outcome: "fallback",
    reason: observed.signedIn === false ? "not-signed-in" : "observation-unknown",
  };
}

function isolationUnverified(observed: CarryoverObserved): boolean {
  return (observed.evidence ?? []).some((item) => /isolation-unverified/i.test(item));
}

function observedWrongTab(observed: CarryoverObserved, expectedTabId: number | undefined): boolean {
  return expectedTabId !== undefined && observed.document?.tabId !== expectedTabId;
}

function verifiedOutcome(
  observed: CarryoverObserved,
  expectedAccount: string,
): CarryoverVerification {
  if (!exactActiveAccount(observed, expectedAccount))
    return { outcome: "fallback", reason: "account-mismatch" };
  if (!destinationIsolationVerified(observed, expectedAccount).ok)
    return { outcome: "fallback", reason: "isolation-unverified" };
  return {
    outcome: "verified-signed-in",
    verifiedAccount: observed.account?.trim() || expectedAccount.trim(),
  };
}

/** Evaluates observed facts and DBSC signals; never infers success without an account match. */
export function evaluateCarryoverOutcome(input: {
  observed: CarryoverObserved | undefined;
  expectedAccount: string;
  dbscDetected: boolean;
  expectedTabId?: number | undefined;
}): CarryoverVerification {
  const { observed, expectedAccount, dbscDetected } = input;
  if (dbscDetected) return { outcome: "fallback", reason: "dbsc" };
  if (!observed) return { outcome: "fallback", reason: "observation-unknown" };
  if (twoFactorObserved(observed)) return { outcome: "fallback", reason: "two-factor" };
  if (isolationUnverified(observed)) return { outcome: "fallback", reason: "isolation-unverified" };
  if (observed.signedIn !== true) return unverifiedObservation(observed);
  if (observedWrongTab(observed, input.expectedTabId))
    return { outcome: "fallback", reason: "observation-unknown" };
  return verifiedOutcome(observed, expectedAccount);
}
