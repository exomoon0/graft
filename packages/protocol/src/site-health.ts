import { z } from "zod";

/** Raw observed per-site request counters from the engine (facts only, no policy). */
export const SiteHealthCounterSchema = z
  .object({
    site: z.string().max(200),
    samples: z.number().int().nonnegative(),
    successCount: z.number().int().nonnegative(),
    rateLimitCount: z.number().int().nonnegative(),
    errorCount: z.number().int().nonnegative(),
    medianLatencyMs: z.number().int().nonnegative(),
    blockedCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SiteHealthCounter = z.infer<typeof SiteHealthCounterSchema>;

/** Local ads/tracking blocker counts for one browser cell (session run). */
export const AdBlockCellSummarySchema = z
  .object({ enabled: z.boolean(), blocked: z.number().int().nonnegative() })
  .strict();
export type AdBlockCellSummary = z.infer<typeof AdBlockCellSummarySchema>;

/** Engine-wide ads/tracking blocker telemetry: total, per-session and per-site counts. */
export const AdBlockTelemetrySchema = z
  .object({
    blocked: z.number().int().nonnegative(),
    sessions: z
      .array(
        z
          .object({ session: z.string().max(200), blocked: z.number().int().nonnegative() })
          .strict(),
      )
      .max(100),
    sites: z
      .array(
        z
          .object({ site: z.string().max(200), blockedCount: z.number().int().nonnegative() })
          .strict(),
      )
      .max(100),
  })
  .strict();
export type AdBlockTelemetry = z.infer<typeof AdBlockTelemetrySchema>;
