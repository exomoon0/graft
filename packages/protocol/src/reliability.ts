import { z } from "zod";

/** Sleep / network wake guard state (no URLs, IPs or socket data). */
export const WakeGuardStatusSchema = z
  .object({
    generation: z.number().int().positive(),
    checks: z.number().int().nonnegative(),
    resets: z.number().int().nonnegative(),
    running: z.boolean(),
    lastCheckAt: z.number().int().nonnegative().nullable(),
    lastReset: z
      .object({
        reason: z.enum(["sleep-jump", "network-change", "proxy-change", "manual"]),
        at: z.number().int().nonnegative(),
        generation: z.number().int().positive(),
        previousGeneration: z.number().int().positive(),
        previousRequests: z.number().int().nonnegative(),
        detail: z.string().max(500),
      })
      .strict()
      .nullable(),
    dispatcher: z
      .object({
        generation: z.number().int().positive(),
        requests: z.number().int().nonnegative(),
        errors: z.number().int().nonnegative(),
        activeSockets: z.number().int().nonnegative(),
        closed: z.boolean(),
      })
      .strict(),
  })
  .strict();

/** Shared SQLite per-origin limiter totals (bounded; never carries origins or URLs). */
export const RateLimiterStatusSchema = z
  .object({
    origins: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    maxOrigins: z.number().int().positive(),
    retentionMs: z.number().int().nonnegative(),
    windowMs: z.number().int().positive(),
    maxRequests: z.number().int().positive(),
  })
  .strict();
