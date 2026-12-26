import { z } from "zod";

// Shared setting vocabulary for `graft settings` and the engine/extension readers: the values
// and defaults both the CLI and the protocol validate against. No storage or browser access here.

export const TAB_MODES = [
  "shared-group",
  "per-agent-group",
  "separate-window",
  "ungrouped",
] as const;
export type TabModeSetting = (typeof TAB_MODES)[number];
export const DEFAULT_TAB_MODE: TabModeSetting = "shared-group";

export const CARRYOVER_POLICIES = ["ask", "allow", "off"] as const;
export type CarryoverPolicySetting = (typeof CARRYOVER_POLICIES)[number];
export const DEFAULT_CARRYOVER_POLICY: CarryoverPolicySetting = "ask";

export const IDLE_TAB_MINUTES = [0, 10, 15, 30, 60] as const;
export type IdleTabMinutes = (typeof IDLE_TAB_MINUTES)[number];
export const DEFAULT_IDLE_TAB_MINUTES: IdleTabMinutes = 15;

export const PARK_IDLE_MINUTES = [0, 5, 10, 15, 30] as const;
export type ParkIdleMinutes = (typeof PARK_IDLE_MINUTES)[number];
export const DEFAULT_PARK_IDLE_MINUTES: ParkIdleMinutes = 0;

export const PRIVATE_NETWORK_PORT_LIMIT = 64;
export const PRIVATE_NETWORK_DEFAULT_PORTS = [3000, 5173, 8080] as const;
export const DOMAIN_PACE_DEFAULT_MS = 250;
export const DOMAIN_PACE_MAX_MS = 10_000;

export const DEFAULT_BACKGROUND_MODE = true;
/**
 * How a hand-off is presented: `notify` keeps the tab in the background and shows the pending
 * badge, popup list and optional desktop notification; `focus` is the explicit opt-in that
 * brings the hand-off tab to the front; `quiet` is for unattended runs and returns a structured
 * blocker instead of interrupting anyone.
 */
export const HANDOFF_MODES = ["notify", "focus", "quiet"] as const;
export type HandoffModeSetting = (typeof HANDOFF_MODES)[number];
export const DEFAULT_HANDOFF_MODE: HandoffModeSetting = "notify";
export const DEFAULT_HANDOFF_NOTIFICATIONS = true;
export const DEFAULT_AGENT_GLOW = true;
export const DEFAULT_OVERLAY_SWEEPER = true;
export const DEFAULT_IMPLICIT_FEED_GUARD = false;
export const DEFAULT_NOTIFICATION_EVENTS = false;
export const DEFAULT_AD_BLOCK = true;

const SITE_LABEL =
  /(^|[.-])(bank|banking|payment|payments|paypal|wallet|password|passwords|vault|1password|bitwarden|lastpass|dashlane|keeper|keepersecurity|stripe|braintree|venmo|cashapp|revolut|wise)([.-]|$)/i;

/** Known financial, payment and password-manager hosts that never carry a session over. */
export const CARRYOVER_PROTECTED_HOSTS = [
  "paypal.com",
  "stripe.com",
  "wise.com",
  "transferwise.com",
  "venmo.com",
  "cash.app",
  "revolut.com",
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citibank.com",
  "hdfcbank.com",
  "icicibank.com",
  "axisbank.com",
  "sbi.co.in",
  "1password.com",
  "bitwarden.com",
  "lastpass.com",
  "dashlane.com",
  "keepersecurity.com",
  "proton.me",
] as const;

/**
 * Whether a host belongs to a sensitive category that stays protected even under
 * `carryoverPolicy=allow`. Matching is deliberately fail-closed and generic.
 */
export function isCarryoverProtectedHost(raw: string): boolean {
  const host = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  if (!host) return false;
  if (
    CARRYOVER_PROTECTED_HOSTS.some(
      (protectedHost) => host === protectedHost || host.endsWith(`.${protectedHost}`),
    )
  )
    return true;
  return /bank/i.test(host) || /password/i.test(host) || SITE_LABEL.test(host);
}

function httpExcludeHost(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.username || url.password ? undefined : url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function bareExcludeHost(value: string): string | undefined {
  if (/[\s/?#=&]/.test(value)) return undefined;
  return value.replace(/^\*\./, "").replace(/:\d+$/, "");
}

function trimHostDots(host: string): string {
  return host.replace(/^\.+/, "").replace(/\.+$/, "");
}

function validExcludeHost(host: string): boolean {
  const pattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
  return (
    Boolean(host) &&
    host.length <= 253 &&
    !host.includes("*") &&
    !host.includes("..") &&
    pattern.test(host)
  );
}

/**
 * Normalizes one `carryoverExcludeSites` entry (a domain, `*.domain` pattern or http(s) URL) to
 * the bare lowercase hostname used by the policy file. Returns undefined when it is not valid.
 */
export function normalizeCarryoverExcludePattern(raw: string): string | undefined {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value) return undefined;
  const host = /^https?:\/\//i.test(value) ? httpExcludeHost(value) : bareExcludeHost(value);
  if (!host) return undefined;
  const normalized = trimHostDots(host);
  return validExcludeHost(normalized) ? normalized : undefined;
}

/**
 * Graft's agent settings, read or changed from outside the settings page (the Graft CLI). Screen
 * recorders (Graft Recorder) switch these on for a recording and restore them after; keep the names.
 */
const AgentSettingsFields = {
  agentInFront: z.boolean(),
  hideAgentCursor: z.boolean(),
  recordAgentTabs: z.boolean(),
  /** Curved pointer and real keystrokes. Off by default so actions stay fast. */
  humanLikeInput: z.boolean(),
  /** Click the first suggestion in the user's own password-manager menu on a sign-in form. */
  passwordManagerAutofill: z.boolean(),
  /** Opt in to relaying remote WebAuthn/passkey requests to a connected local client. */
  webAuthenticationProxy: z.boolean(),
  /** read-only refuses page writes; guard asks before the unexpected; full-access acts. */
  permissionMode: z.enum(["read-only", "guard", "full-access"]),
  /**
   * Where new agent tabs go: shared-group (default) opens them inactive in the user's existing
   * window in the one shared "Graft" tab group; per-agent-group gives each chat its own group in
   * that window; separate-window puts them in their own unfocused window; ungrouped leaves them
   * ungrouped in the user's window (the same as tabGroups off).
   */
  tabMode: z.enum(["shared-group", "per-agent-group", "separate-window", "ungrouped"]),
  /** Background mode: normal runs keep their tabs in the background and never steal focus. */
  backgroundMode: z.boolean(),
  /** How hand-offs are presented: notification-first (default), explicit focus, or quiet. */
  handoffMode: z.enum(HANDOFF_MODES),
  /** Privacy-safe desktop notification when a background hand-off needs the user. */
  handoffNotifications: z.boolean(),
  /** Opt in to dismissing low-risk promos and tours after a blocked action. */
  overlaySweeper: z.boolean(),
  /** Opt-in guard for route-triggered implicit feed loads behind a settings route or dialog. */
  implicitFeedGuard: z.boolean(),
  /** Local ads/tracking blocking on Graft-driven tabs using cached filter rules (on by default). */
  adBlock: z.boolean(),
  /** Send web-page notifications to Graft's event log (graft events, notification routines). */
  notificationEvents: z.boolean(),
  /** Close agent tabs nobody touched for this many minutes (0: never). */
  idleTabMinutes: z.union([
    z.literal(0),
    z.literal(10),
    z.literal(15),
    z.literal(30),
    z.literal(60),
  ]),
  /** Park owned background tabs nobody touched for this many minutes (0: never). */
  parkIdleMinutes: z.union([
    z.literal(0),
    z.literal(5),
    z.literal(10),
    z.literal(15),
    z.literal(30),
  ]),
  /** Refuse private/metadata network destinations in agent work (LAN/SSRF shield). */
  privateNetwork: z.boolean(),
  /** Explicit loopback port exceptions when the private-network shield is on. */
  privateNetworkPorts: z.array(z.number().int().min(1).max(65535)).max(PRIVATE_NETWORK_PORT_LIMIT),
};

export const AgentSettingsSchema = z
  .object({
    agentInFront: AgentSettingsFields.agentInFront.default(false),
    hideAgentCursor: AgentSettingsFields.hideAgentCursor.default(false),
    recordAgentTabs: AgentSettingsFields.recordAgentTabs.default(false),
    humanLikeInput: AgentSettingsFields.humanLikeInput.default(false),
    passwordManagerAutofill: AgentSettingsFields.passwordManagerAutofill.default(false),
    webAuthenticationProxy: AgentSettingsFields.webAuthenticationProxy.default(false),
    permissionMode: AgentSettingsFields.permissionMode.default("guard"),
    tabMode: AgentSettingsFields.tabMode.default("shared-group"),
    backgroundMode: AgentSettingsFields.backgroundMode.default(true),
    handoffMode: AgentSettingsFields.handoffMode.default(DEFAULT_HANDOFF_MODE),
    handoffNotifications: AgentSettingsFields.handoffNotifications.default(
      DEFAULT_HANDOFF_NOTIFICATIONS,
    ),
    overlaySweeper: AgentSettingsFields.overlaySweeper.default(false),
    implicitFeedGuard: AgentSettingsFields.implicitFeedGuard.default(false),
    adBlock: AgentSettingsFields.adBlock.default(true),
    notificationEvents: AgentSettingsFields.notificationEvents.default(false),
    idleTabMinutes: AgentSettingsFields.idleTabMinutes.default(15),
    parkIdleMinutes: AgentSettingsFields.parkIdleMinutes.default(0),
    privateNetwork: AgentSettingsFields.privateNetwork.default(false),
    privateNetworkPorts: AgentSettingsFields.privateNetworkPorts.default([
      ...PRIVATE_NETWORK_DEFAULT_PORTS,
    ]),
  })
  .strict();
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;

/** Only the extension settings present in a `set`; nothing is default-filled. */
function stripLegacyAgentTabView(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (!Object.prototype.hasOwnProperty.call(value, "agentTabView")) return value;
  const rest = { ...(value as Record<string, unknown>) };
  delete rest.agentTabView;
  return rest;
}
export const AgentSettingsUpdateSchema = z.preprocess(
  stripLegacyAgentTabView,
  z.object(AgentSettingsFields).partial().strict(),
);
export type AgentSettingsUpdate = z.infer<typeof AgentSettingsUpdateSchema>;

/**
 * Daemon-owned settings returned alongside the per-browser settings: carryover policy and site
 * exclusions live in the daemon's 0600 policy file, and domain pacing in the daemon process.
 */
const DaemonSettingsFields = {
  carryoverPolicy: z.enum(["ask", "allow", "off"]),
  carryoverExcludeSites: z
    .array(
      z
        .string()
        .min(1)
        .max(253)
        .refine((value) => normalizeCarryoverExcludePattern(value) !== undefined, {
          message: "use a domain or *.domain pattern",
        }),
    )
    .max(2000),
  domainPaceMs: z.number().int().min(0).max(DOMAIN_PACE_MAX_MS),
};
export const DaemonSettingsSchema = z
  .object({
    carryoverPolicy: DaemonSettingsFields.carryoverPolicy.default("ask"),
    carryoverExcludeSites: DaemonSettingsFields.carryoverExcludeSites.default([]),
    domainPaceMs: DaemonSettingsFields.domainPaceMs.default(DOMAIN_PACE_DEFAULT_MS),
  })
  .strict();
export type DaemonSettings = z.infer<typeof DaemonSettingsSchema>;
export const DaemonSettingsUpdateSchema = z.object(DaemonSettingsFields).partial().strict();
export type DaemonSettingsUpdate = z.infer<typeof DaemonSettingsUpdateSchema>;

/** A local client reads (no `set`) or changes the agent settings in every connected Chrome. */
export const CoreSettingsRequestSchema = z
  .object({
    kind: z.literal("core.settings"),
    requestId: z.string().uuid(),
    set: AgentSettingsUpdateSchema.optional(),
    daemon: DaemonSettingsUpdateSchema.optional(),
  })
  .strict();
export const CoreSettingsResultSchema = z
  .object({
    kind: z.literal("core.settings.result"),
    requestId: z.string().uuid(),
    browsers: z.array(z.preprocess(stripLegacyAgentTabView, AgentSettingsSchema)),
    daemon: DaemonSettingsSchema.optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
/** Core asks the extension for its agent settings, applying `set` first. */
export const NativeSettingsRequestSchema = z
  .object({
    kind: z.literal("native.settings"),
    requestId: z.string().uuid(),
    set: AgentSettingsUpdateSchema.optional(),
  })
  .strict();
export const NativeSettingsReplySchema = z
  .object({
    kind: z.literal("native.settings.result"),
    requestId: z.string().uuid(),
    settings: z.preprocess(stripLegacyAgentTabView, AgentSettingsSchema),
  })
  .strict();
