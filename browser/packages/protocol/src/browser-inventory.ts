import { z } from "zod";
import { CheckoutOrderSchema } from "./order.js";

export const BrowserTargetKeySchema = z
  .object({
    clientInstanceId: z.string().uuid(),
    browserRunId: z.string().uuid(),
    tabId: z.number().int().nonnegative(),
    tabIncarnation: z.string().uuid(),
  })
  .strict();
export type BrowserTargetKey = z.infer<typeof BrowserTargetKeySchema>;

export const BrowserWindowSchema = z
  .object({
    windowId: z.number().int().nonnegative(),
    focused: z.boolean(),
    state: z.enum(["normal", "minimized", "maximized", "fullscreen"]),
    type: z.enum(["normal", "popup"]),
  })
  .strict();
export type BrowserWindow = z.infer<typeof BrowserWindowSchema>;

export const BrowserTabSchema = z
  .object({
    target: BrowserTargetKeySchema,
    windowId: z.number().int().nonnegative(),
    index: z.number().int().nonnegative(),
    url: z.string().max(8192),
    title: z.string().max(1024),
    status: z.enum(["loading", "complete", "discarded"]),
    active: z.boolean(),
    pinned: z.boolean(),
    groupId: z.number().int().min(-1),
    documentEpoch: z.number().int().nonnegative(),
    /** Set by browser.tabs(): true only for tabs this chat or session opened. */
    mine: z.boolean().optional(),
    /** Who is driving: the agent (default) or the user, after taking the tab over. */
    control: z.enum(["agent", "user"]).optional(),
    /** True when another chat is driving this tab; browser.activeTab() skips it. */
    heldByOther: z.boolean().optional(),
    /** One of Graft's own pages (home, chat, side panel): listed and drivable, marked as Graft UI. */
    graftUi: z.boolean().optional(),
    /** A pending hand-off: the agent is waiting on the user in this tab since startedAt. */
    handoff: z
      .object({
        message: z.string().max(2000),
        startedAt: z.number().int().nonnegative(),
        /** auth, captcha or cliff-edge: what is in the way (none: a plain hand-off). */
        kind: z.string().max(40).optional(),
        /** The chat (or routine run's chat) whose agent is waiting. */
        chatId: z.string().max(200).optional(),
        /** Optional structured checkout summary shown on the approvals inbox. */
        order: CheckoutOrderSchema.optional(),
        /** Set when this request's total differs from a previously approved total for the tab. */
        previousTotal: z.string().max(40).optional(),
        /** Cliff-edge commitment label ("Pay $42.10"). */
        actionLabel: z.string().max(80).optional(),
        /** Auth handoffs: the exact account observed on handback. */
        expectedAccount: z.string().max(200).optional(),
        /** Destructive handoffs: observable confirmation text/signal. */
        confirmation: z.string().max(300).optional(),
        /** Page URL/origin at handoff start (login redirects are tolerated for auth). */
        expectedUrl: z.string().max(2048).optional(),
        expectedOrigin: z.string().max(300).optional(),
        /** Explicit choices the user picks between; the answer names one of them. */
        choices: z.array(z.string().min(1).max(120)).max(12).optional(),
      })
      .strict()
      .optional(),
    /** Set while the debugger cannot reach the tab (another extension's popup is on top). */
    detached: z.string().max(200).optional(),
    /** Stable session label (p1, p2…), accepted anywhere a tab id is. */
    label: z
      .string()
      .regex(/^p[0-9]{1,3}$/)
      .optional(),
  })
  .strict();
export type BrowserTab = z.infer<typeof BrowserTabSchema>;

export const BrowserInventoryFullSchema = z
  .object({
    kind: z.literal("browser.inventory.full"),
    clientInstanceId: z.string().uuid(),
    browserRunId: z.string().uuid(),
    generation: z.number().int().positive(),
    capabilities: z
      .array(
        z.enum([
          "site-scripts",
          "browser-actions-v2",
          "browser-runtime-v3",
          "browser-runtime-v4",
          "browser-code-v1",
          "trigger-sync-v1",
          "webauthn-proxy-v1",
        ]),
      )
      .max(8)
      .optional(),
    windows: z.array(BrowserWindowSchema).max(256),
    tabs: z.array(BrowserTabSchema).max(2048),
  })
  .strict();
export type BrowserInventoryFull = z.infer<typeof BrowserInventoryFullSchema>;

const BrowserInventoryDeltaSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tab.upsert"), tab: BrowserTabSchema }).strict(),
  z.object({ kind: z.literal("tab.remove"), target: BrowserTargetKeySchema }).strict(),
  z.object({ kind: z.literal("window.upsert"), window: BrowserWindowSchema }).strict(),
  z.object({ kind: z.literal("window.remove"), windowId: z.number().int().nonnegative() }).strict(),
]);

export const BrowserInventoryDeltaMessageSchema = z
  .object({
    kind: z.literal("browser.inventory.delta"),
    clientInstanceId: z.string().uuid(),
    browserRunId: z.string().uuid(),
    generation: z.number().int().positive(),
    sequence: z.number().int().positive(),
    delta: BrowserInventoryDeltaSchema,
  })
  .strict();
export type BrowserInventoryDeltaMessage = z.infer<typeof BrowserInventoryDeltaMessageSchema>;

export const BrowserInventoryReplySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("browser.inventory.applied"),
      generation: z.number().int().positive(),
      lastSequence: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("browser.inventory.resync"),
      generation: z.number().int().positive(),
      expectedSequence: z.number().int().positive(),
    })
    .strict(),
]);
export type BrowserInventoryReply = z.infer<typeof BrowserInventoryReplySchema>;

export const BrowserExecutorHeartbeatSchema = z
  .object({
    kind: z.literal("browser.executor.heartbeat"),
    clientInstanceId: z.string().uuid(),
    browserRunId: z.string().uuid(),
    /** The extension's build-info text; the daemon compares it with the installed build. */
    build: z.string().max(8192).optional(),
  })
  .strict();
export type BrowserExecutorHeartbeat = z.infer<typeof BrowserExecutorHeartbeatSchema>;

export const BrowserExecutorHeartbeatReplySchema = z
  .object({
    kind: z.literal("browser.executor.heartbeat.ack"),
    clientInstanceId: z.string().uuid(),
    browserRunId: z.string().uuid(),
    /** The build the daemon has on disk now; a different extension build reloads itself. */
    build: z.string().max(8192).optional(),
    /** The daemon compared the extension's build with its own and asks it to reload. */
    reload: z.boolean().optional(),
  })
  .strict();
export type BrowserExecutorHeartbeatReply = z.infer<typeof BrowserExecutorHeartbeatReplySchema>;
