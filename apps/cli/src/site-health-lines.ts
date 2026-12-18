import type { SiteHealthCounter } from "@graft/protocol";

// Raw observed per-site counters shared by `graft status` and `graft doctor`. No verdict,
// threshold or action: just the facts the agent or person decides from.

export type { SiteHealthCounter };

export function formatSiteHealthRow(row: SiteHealthCounter): string {
  return (
    `${row.site}: success ${row.successCount}, 429 ${row.rateLimitCount}, ` +
    `errors ${row.errorCount}, median ${row.medianLatencyMs}ms (samples ${row.samples})`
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
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.site !== "string" || !row.site.trim()) continue;
    const numbers = [
      "samples",
      "successCount",
      "rateLimitCount",
      "errorCount",
      "medianLatencyMs",
    ].map((key) => row[key]);
    if (
      !numbers.every(
        (number) => typeof number === "number" && Number.isFinite(number) && number >= 0,
      )
    )
      continue;
    rows.push({
      site: row.site.slice(0, 200),
      samples: Math.floor(row.samples as number),
      successCount: Math.floor(row.successCount as number),
      rateLimitCount: Math.floor(row.rateLimitCount as number),
      errorCount: Math.floor(row.errorCount as number),
      medianLatencyMs: Math.floor(row.medianLatencyMs as number),
    });
  }
  return rows.slice(0, 100);
}
