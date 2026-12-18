import { WakeGuardStatusSchema, RateLimiterStatusSchema } from "./reliability.js";
import { z } from "zod";
import { RemoteSigninCapabilitiesSchema } from "@browserkit/protocol";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
  RemoteActionRequestSchema,
  RemoteContinuationSchema,
} from "./continuation.js";
import { ProtocolVersionSchema } from "./handshake.js";
import { SiteHealthCounterSchema } from "./site-health.js";

export const CoreDiscoverySchema = z
  .object({
    protocolVersion: ProtocolVersionSchema,
    endpoint: z.string().regex(/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/core\/v1$/),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pid: z.number().int().positive(),
  })
  .strict();
export const CoreHelloSchema = z
  .object({
    kind: z.literal("core.hello"),
    protocolVersion: ProtocolVersionSchema,
    clientId: z.string().uuid(),
    surface: z.enum(["orb", "desktop", "development", "cli"]),
    /** Local Core tokens are 43-char base64url; remote tokens may be operator-supplied. */
    token: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[\x21-\x7e]+$/),
    /** The caller's own process id, so its work stops even if the socket lingers after a crash. */
    clientPid: z.number().int().positive().optional(),
  })
  .strict();
/**
 * Sent by a remote Core listener right after an authenticated upgrade: a one-time session token
 * the client presents in `core.hello`. The bearer token that opened the socket is never reused
 * as the hello token.
 */
export const CoreInviteSchema = z
  .object({
    kind: z.literal("core.invite"),
    token: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[\x21-\x7e]+$/),
  })
  .strict();
export const CoreAttentionRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("core.attention.watch") }).strict(),
  z
    .object({
      kind: z.literal("core.attention.read"),
      chatId: z.string().uuid(),
      completionId: z.string().uuid().nullable(),
      viewId: z.string().uuid(),
      visible: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("core.attention.claim"),
      chatId: z.string().uuid(),
      completionId: z.string().uuid(),
    })
    .strict(),
]);
export const CoreAttentionSnapshotSchema = z
  .object({
    kind: z.literal("core.attention.snapshot"),
    chats: z.array(
      z
        .object({
          chatId: z.string().uuid(),
          working: z.boolean(),
          completionId: z.string().uuid().nullable(),
          unread: z.boolean(),
          /** The question this chat is waiting on the user for (ask_user), if any. */
          asking: z.string().max(200).nullable().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export const CoreAttentionClaimSchema = z
  .object({
    kind: z.literal("core.attention.claimed"),
    chatId: z.string().uuid(),
    completionId: z.string().uuid(),
    granted: z.boolean(),
    /** For the notification: the chat's title and what it found, so it says what happened. */
    title: z.string().max(120).optional(),
    summary: z.string().max(200).optional(),
  })
  .strict();
/** A watcher's check passed: shown at once as a notification, before its agent run starts. */
export const CoreAttentionAlertSchema = z
  .object({
    kind: z.literal("core.attention.alert"),
    alertId: z.string().uuid(),
    chatId: z.string().uuid(),
    title: z.string().max(120),
    message: z.string().max(300),
  })
  .strict();
export type CoreAttentionAlert = z.infer<typeof CoreAttentionAlertSchema>;
export type CoreDiscovery = z.infer<typeof CoreDiscoverySchema>;
export type CoreAttentionRequest = z.infer<typeof CoreAttentionRequestSchema>;

/** A local client (the Graft CLI/MCP) asks Core to show a chat as a tab in the connected Chrome. */
export const CoreOpenChatRequestSchema = z
  .object({
    kind: z.literal("core.chat.open"),
    chatId: z.string().uuid(),
    active: z.boolean().optional(),
    /** Type this prompt into the chat's composer on camera before it is sent (graft run --typed). */
    typed: z.string().min(1).max(8000).optional(),
  })
  .strict();
export const CoreOpenChatReplySchema = z
  .object({
    kind: z.literal("core.chat.opened"),
    chatId: z.string().uuid(),
    browsers: z.number().int().nonnegative(),
    /** The chat's tab in the browser that showed it, when Chrome gave one (graft open prints it). */
    tabId: z.number().int().nonnegative().optional(),
    /** typed: whether the prompt was typed into the chat's composer, and why not. */
    typed: z.boolean().optional(),
    recording: z.boolean().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
/** A local client (the Graft CLI/MCP) stops a running chat. */
export const CoreChatStopRequestSchema = z
  .object({
    kind: z.literal("core.chat.stop"),
    requestId: z.string().uuid(),
    chatId: z.string().uuid(),
  })
  .strict();
export const CoreChatStopReplySchema = z
  .object({
    kind: z.literal("core.chat.stopped"),
    requestId: z.string().uuid(),
    chatId: z.string().uuid(),
    stopped: z.boolean(),
    /** Whether a run was actually in flight; false means the chat had already finished. */
    wasRunning: z.boolean().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
/** Core asks the extension to open (or reuse) a chat tab, in the background unless active. */
export const NativeOpenChatSchema = z
  .object({
    kind: z.literal("native.chat.open"),
    chatId: z.string().uuid(),
    active: z.boolean(),
    typed: z.string().min(1).max(8000).optional(),
  })
  .strict();
/** The extension shows a chat's tab (native.chat.open); its tab id, when Chrome gave one. */
export const NativeChatOpenedSchema = z
  .object({
    kind: z.literal("native.chat.opened"),
    chatId: z.string().uuid(),
    tabId: z.number().int().nonnegative().optional(),
  })
  .strict();
/** The extension typed a prompt into a chat's composer (native.chat.open with typed). */
export const NativeChatTypedSchema = z
  .object({
    kind: z.literal("native.chat.typed"),
    chatId: z.string().uuid(),
    ok: z.boolean(),
    /** The chat tab is recording as one of the chat's takes. */
    recording: z.boolean().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();

/** A local client (the Graft MCP) lists or calls the chat tools (browser_code, crawl, ...). */
export const CoreToolRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("core.tool.list"), requestId: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal("core.tool.call"),
      requestId: z.string().uuid(),
      tool: z.enum([
        "browser_code",
        "browser_tabs",
        "crawl",
        "site_mapper",
        "extract",
        "chat_review",
        "routine",
      ]),
      session: z.string().min(1).max(100),
      arguments: z.record(z.string(), z.unknown()),
      /** A name from `graft browsers`: the session's browser work runs only in that Chrome profile. */
      browser: z.string().min(1).max(40).optional(),
    })
    .strict(),
  /** The client cancelled its call (MCP notifications/cancelled): stop the work, not just the wait. */
  z.object({ kind: z.literal("core.tool.cancel"), requestId: z.string().uuid() }).strict(),
]);
export type CoreToolRequest = z.infer<typeof CoreToolRequestSchema>;

/** The longest cell a client may send, in characters. */
export const CORE_BROWSER_CODE_MAX = 65536;
/** The longest a client cell may run, in milliseconds. */
export const CORE_BROWSER_TIMEOUT_MAX = 600000;

/** A local client (the Graft CLI) runs browser code in the user's Chrome, through Core. */
export const CoreBrowserRunRequestSchema = z
  .object({
    kind: z.literal("core.browser.run"),
    requestId: z.string().uuid(),
    code: z.string().min(1).max(CORE_BROWSER_CODE_MAX),
    session: z.string().min(1).max(100),
    timeoutMs: z.number().int().min(1000).max(CORE_BROWSER_TIMEOUT_MAX).optional(),
    /** A name from `graft browsers`: the session runs only in that Chrome profile. */
    browser: z.string().min(1).max(40).optional(),
  })
  .strict();
export const CoreBrowserRunResultSchema = z
  .object({
    kind: z.literal("core.browser.result"),
    requestId: z.string().uuid(),
    value: z.unknown().optional(),
    output: z.string().max(200000).optional(),
    error: z.string().max(20000).optional(),
    detail: z.string().max(20000).optional(),
    /** Allowlisted `graft trace` fields derived from the cell envelope (never its value/code). */
    tabId: z.number().int().nonnegative().optional(),
    url: z.string().max(2048).optional(),
    actions_completed: z.boolean().optional(),
    /**
     * Allowlisted per-action recorder metadata from the envelope steps (op, tab, times,
     * box/point/scroll, origin+path url, safe label): the CLI's trace file keeps it so
     * `graft record stop` can log actions on the clip clock. Never typed values or secrets.
     */
    actions: z
      .array(
        z
          .object({
            op: z.string().min(1).max(40),
            tabId: z.number().int().nonnegative().optional(),
            tStart: z.number(),
            tEnd: z.number().optional(),
            box: z
              .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
              .strict()
              .optional(),
            point: z.object({ x: z.number(), y: z.number() }).strict().optional(),
            scroll: z
              .object({
                direction: z.string().max(10),
                amount: z.number(),
                before: z.number(),
                after: z.number(),
              })
              .strict()
              .optional(),
            url: z.string().max(2048).optional(),
            label: z.string().max(120).optional(),
            role: z.string().max(120).optional(),
            name: z.string().max(120).optional(),
          })
          .strict(),
      )
      .max(256)
      .optional(),
  })
  .strict();
export type CoreBrowserRunRequest = z.infer<typeof CoreBrowserRunRequestSchema>;
export type CoreBrowserRunResult = z.infer<typeof CoreBrowserRunResultSchema>;

const HttpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }, "url must be an http(s) URL");

const CoreTabReceiveTabSchema = z
  .object({
    url: HttpUrlSchema,
    title: z.string().max(300).optional(),
    active: z.boolean().optional(),
    groupId: z.number().int().nonnegative().optional(),
    groupTitle: z.string().max(120).optional(),
  })
  .strict();

const CoreTabReceiveAbilitySchema = z
  .object({
    name: z.string().min(1).max(160),
    site: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    effect: z.enum(["read", "write", "irreversible"]),
    inputs: z.record(z.string(), z.unknown()),
    outputs: z.record(z.string(), z.unknown()).optional(),
    preconditions: z.unknown().optional(),
    writes: z.array(z.unknown()).max(100).optional(),
    ways: z.array(z.string().max(40)).max(20),
    digest: z.string().min(1).max(200),
  })
  .strict();

const CoreTabReceiveNoteSchema = z
  .object({
    kind: z.enum(["selector", "url", "pace", "quirk", "page", "control"]),
    key: z.string().min(1).max(40),
    value: z.string().min(1).max(240),
  })
  .strict();

const CoreTabReceiveSiteSchema = z
  .object({
    site: z.string().min(1).max(200),
    abilities: z.array(CoreTabReceiveAbilitySchema).max(100),
    notes: z.array(CoreTabReceiveNoteSchema).max(240),
  })
  .strict();

/** A local client hands tabs and public site capabilities to another Graft daemon. */
export const CoreTabReceiveRequestSchema = z
  .object({
    kind: z.literal("core.tab.receive"),
    requestId: z.string().uuid(),
    from: z.string().min(1).max(120).optional(),
    /** Explicit destination browser profile on the receiving daemon (name or client id). */
    profile: z.string().min(1).max(80).optional(),
    tabs: z.array(CoreTabReceiveTabSchema).max(50),
    sites: z.array(CoreTabReceiveSiteSchema).max(50),
    /** Optional checked write metadata: step id, idempotency and postcondition to inspect. */
    action: RemoteActionRequestSchema.optional(),
    /** Optional source continuation reference (owning host live tab refs, last verified step). */
    continuation: RemoteContinuationSchema.optional(),
  })
  .strict();

export const CoreTabReceiveResultSchema = z
  .object({
    kind: z.literal("core.tab.receive.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    opened: z.number().int().nonnegative(),
    tabs: z.number().int().nonnegative(),
    abilities: z.number().int().nonnegative(),
    notes: z.number().int().nonnegative(),
    profile: z.string().min(1).max(80).optional(),
    error: z.string().max(2000).optional(),
    actionReceipt: CheckedActionReceiptSchema.optional(),
    lastVerifiedStep: ContinuationStepSchema.optional(),
    uncertain: ContinuationUncertainSchema.optional(),
  })
  .strict();

export type CoreTabReceiveRequest = z.infer<typeof CoreTabReceiveRequestSchema>;
export type CoreTabReceiveResult = z.infer<typeof CoreTabReceiveResultSchema>;

/** A local client (the Graft CLI) uses the user's default model for a tool-calling completion. */
export const CoreModelCompleteRequestSchema = z
  .object({
    kind: z.literal("core.model.complete"),
    requestId: z.string().uuid(),
    systemPrompt: z.string().min(1).max(20000),
    messages: z.array(z.record(z.string(), z.unknown())).min(1).max(100),
    tools: z.array(z.record(z.string(), z.unknown())).max(50),
  })
  .strict();
export const CoreModelCompleteResultSchema = z
  .object({
    kind: z.literal("core.model.result"),
    requestId: z.string().uuid(),
    message: z.record(z.string(), z.unknown()).optional(),
    error: z.string().max(20000).optional(),
  })
  .strict();
/** A local client asks the decision model a closed-set question (`graft decide`). */
export const CoreModelClassifyRequestSchema = z
  .object({
    kind: z.literal("core.model.classify"),
    requestId: z.string().uuid(),
    state: z.record(z.string(), z.unknown()),
    questions: z.record(z.string().max(80), z.record(z.string(), z.unknown())),
  })
  .strict();
export type CoreModelCompleteRequest = z.infer<typeof CoreModelCompleteRequestSchema>;
export type CoreModelCompleteResult = z.infer<typeof CoreModelCompleteResultSchema>;

/** A local client (the Graft CLI) reads or changes the sites agents may not use. */
export const CoreBlockedSitesRequestSchema = z
  .object({
    kind: z.literal("core.blocked-sites"),
    requestId: z.string().uuid(),
    action: z.enum(["read", "add", "remove"]),
    site: z.string().min(1).max(200).optional(),
  })
  .strict();
export const CoreBlockedSitesResultSchema = z
  .object({
    kind: z.literal("core.blocked-sites.result"),
    requestId: z.string().uuid(),
    sites: z.array(z.string().max(200)).max(2000),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreBlockedSitesRequest = z.infer<typeof CoreBlockedSitesRequestSchema>;
export type CoreBlockedSitesResult = z.infer<typeof CoreBlockedSitesResultSchema>;
/** Core asks the extension for its blocked sites, changing them first if asked. */
export const NativeBlockedSitesRequestSchema = z
  .object({
    kind: z.literal("native.blocked-sites"),
    requestId: z.string().uuid(),
    action: z.enum(["read", "add", "remove", "replace"]),
    site: z.string().min(1).max(200).optional(),
    /** replace: the whole list, as browserkit's site-rules.json has it. */
    sites: z.array(z.string().max(200)).max(2000).optional(),
  })
  .strict();
export const NativeBlockedSitesReplySchema = z
  .object({
    kind: z.literal("native.blocked-sites.result"),
    requestId: z.string().uuid(),
    sites: z.array(z.string().max(200)).max(2000),
    error: z.string().max(2000).optional(),
  })
  .strict();

/**
 * Graft's agent settings, read or changed from outside the settings page (the Graft CLI). Screen
 * recorders (Graft Recorder) switch these on for a recording and restore them after; keep the names.
 */
export const AgentSettingsSchema = z
  .object({
    agentInFront: z.boolean(),
    hideAgentCursor: z.boolean(),
    agentTabView: z.enum(["auto", "split", "thumbnails"]),
    recordAgentTabs: z.boolean().default(false),
    /** Curved pointer and real keystrokes. Off by default so actions stay fast. */
    humanLikeInput: z.boolean().default(false),
    /** Click the first suggestion in the user's own password-manager menu on a sign-in form. */
    passwordManagerAutofill: z.boolean().default(false),
    /** Opt in to relaying remote WebAuthn/passkey requests to a connected local client. */
    webAuthenticationProxy: z.boolean().default(false),
    /** read-only refuses page writes; guard asks before the unexpected; full-access acts. */
    permissionMode: z.enum(["read-only", "guard", "full-access"]).default("guard"),
    /**
     * Where new agent tabs go: shared-group (default) opens them inactive in the user's
     * existing window in the one shared "Graft" tab group; per-agent-group gives each chat
     * its own group in that window; separate-window puts them in their own unfocused window.
     */
    tabMode: z.enum(["shared-group", "per-agent-group", "separate-window"]).default("shared-group"),
  })
  .strict();
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;
/** A local client reads (no `set`) or changes the agent settings in every connected Chrome. */
export const CoreSettingsRequestSchema = z
  .object({
    kind: z.literal("core.settings"),
    requestId: z.string().uuid(),
    set: AgentSettingsSchema.partial().optional(),
  })
  .strict();
/** Core asks the extension for its agent settings, applying `set` first. */
export const NativeSettingsRequestSchema = z
  .object({
    kind: z.literal("native.settings"),
    requestId: z.string().uuid(),
    set: AgentSettingsSchema.partial().optional(),
  })
  .strict();
export const NativeSettingsReplySchema = z
  .object({
    kind: z.literal("native.settings.result"),
    requestId: z.string().uuid(),
    settings: AgentSettingsSchema,
  })
  .strict();

/** `graft record`: arm, read or clear the beat bus (chrome.storage.session) in every connected Chrome. */
export const FilmActionSchema = z.enum(["arm", "disarm", "read", "clear"]);
export type FilmAction = z.infer<typeof FilmActionSchema>;
export const CoreFilmRequestSchema = z
  .object({ kind: z.literal("core.film"), requestId: z.string().uuid(), action: FilmActionSchema })
  .strict();
export const NativeFilmRequestSchema = z
  .object({
    kind: z.literal("native.film"),
    requestId: z.string().uuid(),
    action: FilmActionSchema,
  })
  .strict();
export const NativeFilmReplySchema = z
  .object({
    kind: z.literal("native.film.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    beats: z.array(z.record(z.string(), z.unknown())).max(5000),
  })
  .strict();

/**
 * A local client (`graft browsers`) lists the connected browsers (one per Chrome profile) and can
 * name one. A name is how `graft run --browser <name>` keeps a chat in that one browser.
 */
export const CoreBrowsersRequestSchema = z
  .object({
    kind: z.literal("core.browsers"),
    requestId: z.string().uuid(),
    /** browser: an id (or its first characters) or a current name; name "" clears it. */
    rename: z
      .object({ browser: z.string().min(1).max(100), name: z.string().max(40) })
      .strict()
      .optional(),
  })
  .strict();
export const CoreBrowserSummarySchema = z
  .object({
    clientInstanceId: z.string().max(100),
    name: z.string().max(40).optional(),
    tabs: z.number().int().nonnegative(),
    /** The sites open in it, most tabs first, so a person can tell the profiles apart. */
    sites: z.array(z.string().max(200)).max(10),
  })
  .strict();
export const CoreBrowsersResultSchema = z
  .object({
    kind: z.literal("core.browsers.result"),
    requestId: z.string().uuid(),
    browsers: z.array(CoreBrowserSummarySchema).max(50),
    error: z.string().max(2000).optional(),
  })
  .strict();
/** A local client keeps a chat in one named browser: its tab opens and its steps run only there. */
export const CoreChatPinRequestSchema = z
  .object({
    kind: z.literal("core.chat.pin"),
    requestId: z.string().uuid(),
    chatId: z.string().uuid(),
    browser: z.string().min(1).max(40),
  })
  .strict();
export const CoreChatPinnedSchema = z
  .object({
    kind: z.literal("core.chat.pinned"),
    requestId: z.string().uuid(),
    chatId: z.string().uuid(),
    ok: z.boolean(),
    error: z.string().max(2000).optional(),
  })
  .strict();
/** App-level health: the daemon event loop, then the extension, then the engine. */
export const CoreHealthRequestSchema = z
  .object({
    kind: z.literal("core.health"),
    requestId: z.string().uuid(),
  })
  .strict();
export const CoreHealthResultSchema = z
  .object({
    kind: z.literal("core.health.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    daemon: z.literal(true),
    extension: z.boolean(),
    engine: z.boolean(),
    /**
     * The build the running extension reported in its heartbeat: a string when it reports one,
     * null when it answered but reports none (it predates the build field and cannot reload
     * itself), absent when unknown (no extension answered, or none has reported yet).
     */
    extensionBuild: z.string().max(8192).nullable().optional(),
    protocolVersion: ProtocolVersionSchema,
    engineProtocol: ProtocolVersionSchema.optional(),
    ms: z.number().int().nonnegative(),
    cdpFailures: z
      .array(
        z
          .object({
            label: z.string().max(200),
            count: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    /** Raw observed per-site request counters from the engine (no policy, no alerts). */
    siteHealth: z.array(SiteHealthCounterSchema).max(100).optional(),
    wakeGuard: WakeGuardStatusSchema.optional(),
    rateLimiter: RateLimiterStatusSchema.optional(),
  })
  .strict();
export const CorePingRequestSchema = z
  .object({
    kind: z.literal("core.ping"),
    requestId: z.string().uuid(),
  })
  .strict();
export const CorePingResultSchema = z
  .object({
    kind: z.literal("core.ping.result"),
    requestId: z.string().uuid(),
    ok: z.literal(true),
  })
  .strict();
/** Whether a chat, ability, or routine is running. `graft update` waits while this is busy. */
export const CoreActivityRequestSchema = z
  .object({
    kind: z.literal("core.activity"),
    requestId: z.string().uuid(),
  })
  .strict();
export const CoreActivityResultSchema = z
  .object({
    kind: z.literal("core.activity.result"),
    requestId: z.string().uuid(),
    idle: z.boolean(),
    busy: z.array(z.string().max(200)).max(20),
  })
  .strict();
export type CoreBrowserSummary = z.infer<typeof CoreBrowserSummarySchema>;

/** `graft attention`: the chats, routines and sweeps waiting on the user, and answering one. */
export const CoreWaitingRequestSchema = z
  .object({
    kind: z.literal("core.waiting"),
    requestId: z.string().uuid(),
    action: z.enum(["list", "resolve"]),
    id: z.string().min(1).max(40).optional(),
    /** resolve: done (the user finished it) or cancelled (dismiss it). */
    answer: z.enum(["done", "cancelled"]).optional(),
  })
  .strict();
export type CoreWaitingRequest = z.infer<typeof CoreWaitingRequestSchema>;

/** Honest remote sign-in capability matrix plus live WebAuthn proxy runtime detection. */
export const CoreSigninCapabilitiesRequestSchema = z
  .object({
    kind: z.literal("core.signin-capabilities"),
    requestId: z.string().uuid(),
  })
  .strict();
export const CoreSigninCapabilitiesResultSchema = z
  .object({
    kind: z.literal("core.signin-capabilities.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    capabilities: RemoteSigninCapabilitiesSchema,
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreSigninCapabilitiesRequest = z.infer<typeof CoreSigninCapabilitiesRequestSchema>;

/** Observed site-account facts on one browser profile (no cookies or tokens). */
export const SiteAccountObservationSchema = z
  .object({
    site: z.string().max(253),
    signedIn: z.union([z.boolean(), z.literal("unknown")]),
    account: z.string().max(200).optional(),
    accounts: z.array(z.string().max(200)).max(20).optional(),
    evidence: z.array(z.string().max(200)).max(20).optional(),
    observedAt: z.string().max(60).optional(),
    /** Observed challenge marker (for example two-factor) when the page is not signed in yet. */
    challenge: z.string().max(40).optional(),
  })
  .strict();
export type SiteAccountObservation = z.infer<typeof SiteAccountObservationSchema>;

/** Truthful observed account facts for one destination host/profile/site scope. */
export const CoreSiteAccountRequestSchema = z
  .object({
    kind: z.literal("core.site-account"),
    requestId: z.string().uuid(),
    site: z.string().min(1).max(253),
    account: z.string().max(200).optional(),
    profile: z.string().max(100).optional(),
  })
  .strict();
export const CoreSiteAccountResultSchema = z
  .object({
    kind: z.literal("core.site-account.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    site: z.string().max(253),
    account: z.string().max(200).optional(),
    observed: SiteAccountObservationSchema.optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreSiteAccountRequest = z.infer<typeof CoreSiteAccountRequestSchema>;

/** Unified HumanRequest lifecycle actions over Core (approvals/attention/remote-view). */
export const CoreApprovalsRequestSchema = z
  .object({
    kind: z.literal("core.approvals"),
    requestId: z.string().uuid(),
    action: z.enum(["state", "open", "takeover", "handback", "approve", "deny", "check"]),
    id: z.string().min(1).max(64).optional(),
  })
  .strict();
export const CoreApprovalsResultSchema = z
  .object({
    kind: z.literal("core.approvals.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    action: z.string().max(40).optional(),
    entries: z.array(z.unknown()).optional(),
    count: z.number().int().nonnegative().optional(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreApprovalsRequest = z.infer<typeof CoreApprovalsRequestSchema>;

/** Daemon-owned Patches slugs/links for `graft patches --host`. */
export const CorePatchesRequestSchema = z
  .object({
    kind: z.literal("core.patches"),
    requestId: z.string().uuid(),
    action: z.enum(["list", "url", "open"]),
    slug: z.string().min(1).max(64).optional(),
  })
  .strict();
export const CorePatchesResultSchema = z
  .object({
    kind: z.literal("core.patches.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    url: z.string().max(2048).optional(),
    origin: z.string().max(2048).optional(),
    patches: z.array(z.object({ slug: z.string().max(64), url: z.string().max(2048) })).optional(),
    slug: z.string().max(64).optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CorePatchesRequest = z.infer<typeof CorePatchesRequestSchema>;

/** Daemon-owned triggers for `graft trigger --host` (the bridge watches that daemon's file). */
export const CoreTriggersRequestSchema = z
  .object({
    kind: z.literal("core.triggers"),
    requestId: z.string().uuid(),
    action: z.enum(["create", "list", "delete"]),
    on: z.enum(["url", "dom", "ws", "download"]).optional(),
    match: z.string().max(1000).optional(),
    run: z.string().max(20000).optional(),
    webhook: z.string().max(2000).optional(),
    id: z.string().min(1).max(100).optional(),
  })
  .strict();
export const CoreTriggersResultSchema = z
  .object({
    kind: z.literal("core.triggers.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    triggers: z.array(z.unknown()).optional(),
    trigger: z.unknown().optional(),
    removed: z.boolean().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreTriggersRequest = z.infer<typeof CoreTriggersRequestSchema>;

/** The selected daemon's mapped-site registry (never silently the controller's local file). */
export const CoreSitesRequestSchema = z
  .object({
    kind: z.literal("core.sites"),
    requestId: z.string().uuid(),
  })
  .strict();
export const CoreSitesResultSchema = z
  .object({
    kind: z.literal("core.sites.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    sites: z.array(z.unknown()).optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreSitesRequest = z.infer<typeof CoreSitesRequestSchema>;
