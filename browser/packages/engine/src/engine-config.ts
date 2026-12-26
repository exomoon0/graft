import { adBlockEnabled } from "./adblock-filter.js";
import {
  BACKGROUND_MODE_KEY,
  backgroundModeFromStored,
  type FocusPolicy,
} from "./native-browser-focus.js";
import {
  HANDOFF_MODE_KEY,
  HANDOFF_NOTIFICATIONS_KEY,
  handoffModeFromStored,
  handoffNotificationsFromStored,
  type HandoffMode,
} from "./native-browser-handoff-mode.js";

/** chrome.storage.local keys the engine and Graft's settings surface share. */
export const PRIVATE_NETWORK_KEY = "private-network";
export const PRIVATE_NETWORK_PORTS_KEY = "private-network-ports";
/** chrome.storage.local key for the ad/tracker blocker (on unless explicitly false). */
export const AD_BLOCK_KEY = "graft-ad-block";
export const DEFAULT_PRIVATE_NETWORK_PORTS = [3000, 5173, 8080] as const;

// Host-specific presentation. Each extension that embeds the engine sets these once at startup.
export interface EngineConfig {
  /** Toolbar tooltip while an agent controls a tab. */
  controllingTitle: (owner: string) => string;
  /** Toolbar tooltip once control ends. */
  idleTitle: string;
  /** Extension-relative icon used for hand-off notifications. */
  notificationIcon: string;
  /** Whether tabs an agent opens are grouped per session. */
  tabGroups: boolean;
  /** Label of a session's tab group; the host may pass the chat, routine or session name. */
  tabGroupTitle: (owner: string, ownerTitle?: string) => string;
  /** How a chat page shows its agent's tabs: Split View beside the chat, or live thumbnails. */
  /** How a chat shows the tabs its agent works in; the host may answer per chat. */
  agentView: (chatId: string) => Promise<"split" | "thumbnails">;
  /**
   * Whether the agent works in the foreground: its tabs open active and switching activates them.
   * Off by default. Screen recorders (Graft Recorder) rely on it to film the agent's work; keep it.
   */
  agentInFront: () => Promise<boolean>;
  /**
   * Background mode: normal runs stay in background tabs and never steal focus (no
   * Page.bringToFront, no window focus) while they paste, type or read. On by default;
   * explicit foreground actions (a hand-off, a visible sign-in, Work in front) still come
   * forward. The engine setting `backgroundMode` writes the same storage key.
   */
  backgroundMode: () => Promise<boolean>;
  /**
   * How hand-offs present: notify (default; badge, popup, optional desktop notification, never
   * focus), focus (explicit opt-in that fronts the hand-off tab) or quiet (unattended structured
   * blocker, no interruption).
   */
  handoffMode: () => Promise<HandoffMode>;
  /** Whether notify mode may show a privacy-safe desktop notification. */
  handoffNotifications: () => Promise<boolean>;
  /**
   * Whether every tab a chat drives is recorded (native-browser-takes.ts). Off by default. Screen
   * recorders (Graft Recorder) switch it on for a run and collect the takes; keep it.
   */
  recordAgentTabs: () => Promise<boolean>;
  /**
   * Where a new tab goes when the caller did not choose: its own background window for bulk or
   * outside work, or the user's window for an interactive chat. Hosts decide from their origin.
   */
  defaultSpace: (owner: string) => "window" | "tabs";
  /**
   * Whether to hide the agent cursor. Off by default. Screen recorders (Graft Recorder)
   * draw their own cursor and rely on this; keep it.
   */
  hideAgentCursor: () => Promise<boolean>;
  /** CSS colour of the toolbar badge: neutral here, a product colour in hosts such as Graft. */
  agentBadgeColor: () => Promise<string>;
  /**
   * Whether every page write is refused right now (the user chose read-only permissions).
   * Readings, screenshots, navigation and downloads still work. Off by default; hosts opt in.
   */
  pageWritesLocked?: () => Promise<boolean>;
  /** Opt-in private/metadata network refusal for agent work. */
  privateNetwork: () => Promise<boolean>;
  privateNetworkPorts: () => Promise<number[]>;
  /**
   * Whether Graft may click the first suggestion in the user's own password-manager menu
   * (Proton Pass, 1Password, Bitwarden and the like) instead of removing it. Off by default; the
   * engine setting `passwordManagerAutofill` writes the same storage key.
   */
  allowPasswordManagerAutofill: () => Promise<boolean>;
  /**
   * Opt-in guard that surfaces route-triggered feed/timeline loads behind a dialog or a
   * settings-like route and remembers destinations known to do it. Off by default.
   */
  implicitFeedGuard?: () => Promise<boolean>;
  /**
   * Whether Graft-driven tabs use the local ads/tracking blocker. On by default;
   * `adBlock: false` or GRAFT_AD_BLOCK=0 turns it off.
   */
  adBlock?: () => Promise<boolean>;
  /**
   * Multiplier for CDP time limits. 1 is the table. Raise it on a slow machine; there is no
   * automatic read retry, because a retry would hit the single-flight rule and fail at once.
   */
  cdpLimitFactor: number;
}

export const engineConfig: EngineConfig = {
  controllingTitle: () => "An agent is controlling this tab",
  idleTitle: "browserkit",
  notificationIcon: "icon-128.png",
  tabGroups: true,
  tabGroupTitle: (_owner, title) => title ?? "Agent",
  agentView: () => Promise.resolve("split"),
  agentInFront: () => Promise.resolve(false),
  backgroundMode: async () =>
    backgroundModeFromStored(
      (
        (await chrome.storage.local.get(BACKGROUND_MODE_KEY).catch(() => ({}))) as Record<
          string,
          unknown
        >
      )[BACKGROUND_MODE_KEY],
    ),
  handoffMode: async () =>
    handoffModeFromStored(
      (
        (await chrome.storage.local.get(HANDOFF_MODE_KEY).catch(() => ({}))) as Record<
          string,
          unknown
        >
      )[HANDOFF_MODE_KEY],
    ),
  handoffNotifications: async () =>
    handoffNotificationsFromStored(
      (
        (await chrome.storage.local.get(HANDOFF_NOTIFICATIONS_KEY).catch(() => ({}))) as Record<
          string,
          unknown
        >
      )[HANDOFF_NOTIFICATIONS_KEY],
    ),
  recordAgentTabs: () => Promise.resolve(false),
  hideAgentCursor: async () =>
    (
      (await chrome.storage.local.get("browserkit-hide-agent-cursor").catch(() => ({}))) as Record<
        string,
        unknown
      >
    )["browserkit-hide-agent-cursor"] === true,
  agentBadgeColor: () => Promise.resolve("#8b93a7"),
  privateNetwork: async () =>
    Boolean(
      (
        (await chrome.storage.local.get(PRIVATE_NETWORK_KEY).catch(() => ({}))) as Record<
          string,
          unknown
        >
      )[PRIVATE_NETWORK_KEY],
    ),
  privateNetworkPorts: async () => {
    const saved = await chrome.storage.local
      .get(PRIVATE_NETWORK_PORTS_KEY)
      .catch(() => ({}) as Record<string, unknown>);
    const ports = saved[PRIVATE_NETWORK_PORTS_KEY];
    return Array.isArray(ports)
      ? ports.map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
      : [...DEFAULT_PRIVATE_NETWORK_PORTS];
  },
  allowPasswordManagerAutofill: async () =>
    (
      (await chrome.storage.local
        .get("graft-allow-password-manager-autofill")
        .catch(() => ({}))) as Record<string, unknown>
    )["graft-allow-password-manager-autofill"] === true,
  implicitFeedGuard: async () =>
    (
      (await chrome.storage.local.get("graft-implicit-feed-guard").catch(() => ({}))) as Record<
        string,
        unknown
      >
    )["graft-implicit-feed-guard"] === true,
  adBlock: async () => {
    const stored = (await chrome.storage.local.get(AD_BLOCK_KEY).catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return adBlockEnabled(stored[AD_BLOCK_KEY]);
  },
  defaultSpace: () => "tabs",
  cdpLimitFactor: 1,
};

export function configureEngine(patch: Partial<EngineConfig>): void {
  Object.assign(engineConfig, patch);
}

/** The focus policy right now, from the host's settings; a failed read keeps the safe side. */
export async function currentFocusPolicy(extra: Partial<FocusPolicy> = {}): Promise<FocusPolicy> {
  return {
    backgroundMode: await engineConfig.backgroundMode().catch(() => true),
    agentInFront: await engineConfig.agentInFront().catch(() => false),
    ...extra,
  };
}

/** The hand-off presentation right now; a failed read stays notification-first. */
export async function currentHandoffMode(): Promise<HandoffMode> {
  return engineConfig.handoffMode().catch(() => "notify");
}
