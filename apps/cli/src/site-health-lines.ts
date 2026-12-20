import type { SiteHealthCounter } from "@graft/protocol";

// Raw observed per-site counters shared by `graft status` and `graft doctor`. No verdict,
// threshold or action: just the facts the agent or person decides from.

export type { SiteHealthCounter };

export function formatSiteHealthRow(row: SiteHealthCounter): string {
  return (
    `${row.site}: success ${row.successCount}, 429 ${row.rateLimitCount}, ` +
    `errors ${row.errorCount}, median ${row.medianLatencyMs}ms (samples ${row.samples})` +
    (row.blockedCount ? `, ad-blocked ${row.blockedCount}` : "")
  );
}

export function formatSiteHealthRows(rows: readonly SiteHealthCounter[], max = 10): string {
  const shown = rows.slice(0, max).map(formatSiteHealthRow);
  if (rows.length > max) shown.push(`+${rows.length - max} more`);
  return shown.join("; ");
}

/** Validate a raw health reply's siteHealth array into counters, or undefined when absent. */
export function siteHealthFromReply(reply: unknown): SiteHealthCounter[] | undefined {
  if (!reply || typeof reply !== "object") return undefined;
  const value = (reply as { siteHealth?: unknown }).siteHealth;
  if (!Array.isArray(value)) return undefined;
  const rows: SiteHealthCounter[] = [];
  for (const item of value) {
    const row = validSiteRow(item);
    if (row) rows.push(row);
  }
  return rows.slice(0, 100);
}

function validSiteRow(item: unknown): SiteHealthCounter | undefined {
  if (!item || typeof item !== "object") return undefined;
  const row = item as Record<string, unknown>;
  if (typeof row.site !== "string" || !row.site.trim()) return undefined;
  const keys = ["samples", "successCount", "rateLimitCount", "errorCount", "medianLatencyMs"];
  if (!keys.every((key) => nonNegative(row[key]))) return undefined;
  return rowOf(row);
}

function nonNegative(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function rowOf(row: Record<string, unknown>): SiteHealthCounter {
  const blockedCount = nonNegative(row.blockedCount)
    ? Math.floor(row.blockedCount as number)
    : undefined;
  return {
    site: String(row.site).slice(0, 200),
    samples: Math.floor(row.samples as number),
    successCount: Math.floor(row.successCount as number),
    rateLimitCount: Math.floor(row.rateLimitCount as number),
    errorCount: Math.floor(row.errorCount as number),
    medianLatencyMs: Math.floor(row.medianLatencyMs as number),
    ...(blockedCount !== undefined ? { blockedCount } : {}),
  };
}
