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
  })
  .strict();
export type SiteHealthCounter = z.infer<typeof SiteHealthCounterSchema>;
