// Drift guard: decide whether a failing mapped operation or watcher is a broken tool (repair it)
// or a site that is down or throttling (wait, never repair), and check that a proposed repair
// keeps the operation's contract. Pure functions, so every rule is unit-tested.

export type SiteFailureKind = "ok" | "site_unavailable" | "signed_out" | "broken";

export interface FailureEvidence {
  httpStatus: number;
  body?: string;
  headers?: Record<string, string>;
  /** The site served pages earlier in this session (an outage now is likely throttling). */
  loadedEarlier?: boolean;
}

export interface FailureVerdict {
  kind: SiteFailureKind;
  reason: string;
  /** Only a broken tool may be repaired. */
  repairable: boolean;
}

const OUTAGE_TEXT =
  /\b(under maintenance|scheduled maintenance|temporarily unavailable|service unavailable|site is down|be right back|we'?ll be back|too many requests|rate limit(ed)?|bad gateway|gateway time-?out|server is busy|try again later)\b/i;
const THROTTLE_PAGE =
  /(cf-error-details|cloudflare ray id|error 10(15|20)|attention required|checking your browser|just a moment\.\.\.)/i;

function header(evidence: FailureEvidence, name: string): string | undefined {
  for (const [key, value] of Object.entries(evidence.headers ?? {}))
    if (key.toLowerCase() === name) return value;
  return undefined;
}

function verdict(kind: SiteFailureKind, reason: string): FailureVerdict {
  return { kind, reason, repairable: kind === "broken" };
}

const DOWN_STATUSES = new Set([502, 503, 504, 520, 522]);

function statusReason(evidence: FailureEvidence): string | undefined {
  const status = evidence.httpStatus;
  if (status === 429) return "the site asked us to slow down (429)";
  if (DOWN_STATUSES.has(status)) return `the site is down or overloaded (${status})`;
  if (header(evidence, "retry-after")) return "the site sent Retry-After";
  return undefined;
}

function pageReason(evidence: FailureEvidence): string | undefined {
  const status = evidence.httpStatus;
  const body = (evidence.body ?? "").slice(0, 20_000);
  if (THROTTLE_PAGE.test(body)) return "the site showed a throttle or bot-check page";
  if (status >= 500) return `the site returned a server error (${status})`;
  const outagePage = status >= 400 || evidence.loadedEarlier || body.length < 4000;
  if (OUTAGE_TEXT.test(body) && outagePage) return "the site showed an outage or maintenance page";
  return undefined;
}

function outageReason(evidence: FailureEvidence): string | undefined {
  return statusReason(evidence) ?? pageReason(evidence);
}

/** Outages and throttling are never a broken tool; only the rest may trigger a repair. */
export function classifySiteFailure(evidence: FailureEvidence): FailureVerdict {
  const outage = outageReason(evidence);
  if (outage)
    return verdict(
      "site_unavailable",
      evidence.loadedEarlier
        ? `${outage}, after it served pages earlier: likely throttling`
        : outage,
    );
  if (evidence.httpStatus === 401 || evidence.httpStatus === 403)
    return verdict("signed_out", `the site refused the session (${evidence.httpStatus})`);
  if (evidence.httpStatus >= 400 || evidence.httpStatus === 0)
    return verdict("broken", `the call failed (${evidence.httpStatus})`);
  return verdict("ok", "the call answered");
}

/** Health probes classify stale mappings, not every runtime 410 (which may name a single item). */
export function mappedRouteHealth(
  recordedUrl: string | undefined,
  finalUrl: string | undefined,
  status: number,
): "stale" | "origin-changed" | undefined {
  if (!recordedUrl || !finalUrl) return undefined;
  try {
    const recorded = new URL(recordedUrl);
    const final = new URL(finalUrl);
    if (![recorded.protocol, final.protocol].every((protocol) => /^https?:$/.test(protocol)))
      return undefined;
    if (recorded.origin !== final.origin) return "origin-changed";
    return status === 410 && recorded.pathname === final.pathname ? "stale" : undefined;
  } catch {
    return undefined;
  }
}

export interface OutputBaseline {
  /** Row counts of recent healthy runs. */
  rowCounts: number[];
  /** Output fields every healthy row had. */
  requiredFields: string[];
}

export interface DriftReport {
  drifted: boolean;
  reasons: string[];
  missingFields: string[];
  emptied: boolean;
}

function fieldsOf(rows: readonly Record<string, unknown>[]): Set<string> {
  const present = new Set<string>();
  for (const row of rows)
    for (const [key, value] of Object.entries(row))
      if (value !== undefined && value !== null && value !== "") present.add(key);
  return present;
}

/** Silent breakage: rows vanish against a non-empty history, or required fields disappear. */
export function detectDrift(
  baseline: OutputBaseline,
  rows: readonly Record<string, unknown>[],
): DriftReport {
  const reasons: string[] = [];
  const healthy = baseline.rowCounts.filter((count) => count > 0);
  const emptied = rows.length === 0 && healthy.length > 0;
  if (emptied) reasons.push(`0 rows; recent healthy runs had ${Math.min(...healthy)}+`);
  const present = fieldsOf(rows);
  const missingFields = rows.length
    ? baseline.requiredFields.filter((field) => !present.has(field))
    : [];
  if (missingFields.length) reasons.push(`missing output fields: ${missingFields.join(", ")}`);
  return { drifted: reasons.length > 0, reasons, missingFields, emptied };
}

export interface CapturedCall {
  input: Record<string, unknown>;
  httpStatus: number;
  body: string;
  capturedAt: string;
}

export interface DriftSnapshot {
  operation: string;
  original: CapturedCall;
  failing: CapturedCall;
  drift: DriftReport;
  verdict: FailureVerdict;
}

/** The failing call kept beside the original recording, so repair replays the failing input. */
export function driftSnapshot(
  operation: string,
  original: CapturedCall,
  failing: CapturedCall,
  drift: DriftReport,
): DriftSnapshot {
  return {
    operation,
    original,
    failing,
    drift,
    verdict: classifySiteFailure({ httpStatus: failing.httpStatus, body: failing.body }),
  };
}

/** Repair only a broken or silently drifted tool, never an outage or a signed-out session. */
export function shouldRepair(verdictOf: FailureVerdict, drift?: DriftReport): boolean {
  if (verdictOf.kind === "site_unavailable" || verdictOf.kind === "signed_out") return false;
  return verdictOf.repairable || Boolean(drift?.drifted);
}
