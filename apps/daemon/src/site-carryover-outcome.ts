// Truthful outcome evaluation for scoped carryover: success requires an observed account match.
// DBSC, 2FA challenges, rejected cookies and unknown observations all fall back to Layer 2.
import type { CarryoverFallbackReason, CarryoverObserved, CarryoverOutcome } from "@graft/protocol";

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

function candidates(observed: CarryoverObserved): string[] {
  return [observed.account ?? "", ...(observed.accounts ?? [])]
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function accountMatches(observed: CarryoverObserved, expected: string): boolean {
  const wanted = expected.trim().toLowerCase();
  if (!wanted) return false;
  return candidates(observed).some(
    (value) => value === wanted || value.includes(wanted) || wanted.includes(value),
  );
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

/** Evaluates observed facts and DBSC signals; never infers success without an account match. */
export function evaluateCarryoverOutcome(input: {
  observed: CarryoverObserved | undefined;
  expectedAccount: string;
  dbscDetected: boolean;
}): CarryoverVerification {
  const { observed, expectedAccount, dbscDetected } = input;
  if (dbscDetected) return { outcome: "fallback", reason: "dbsc" };
  if (!observed) return { outcome: "fallback", reason: "observation-unknown" };
  if (twoFactorObserved(observed)) return { outcome: "fallback", reason: "two-factor" };
  if (observed.signedIn === false)
    return {
      outcome: "fallback",
      reason: rejectedCookies(observed) ? "cookies-rejected" : "not-signed-in",
    };
  if (observed.signedIn === "unknown")
    return {
      outcome: "fallback",
      reason: rejectedCookies(observed) ? "cookies-rejected" : "observation-unknown",
    };
  if (!accountMatches(observed, expectedAccount))
    return { outcome: "fallback", reason: "account-mismatch" };
  return {
    outcome: "verified-signed-in",
    verifiedAccount: observed.account?.trim() || expectedAccount.trim(),
  };
}
