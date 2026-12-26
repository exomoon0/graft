import {
  GROUP_MODE_KEY,
  agentTabGroupingEnabled,
  groupMode,
  setAgentTabGrouping,
} from "./native-browser-groups.js";
import { writeTabMode } from "./native-browser-tab-mode.js";
import {
  HUMAN_LIKE_INPUT_KEY,
  applyHumanLikeInput,
  humanLikeInputOn,
} from "./native-browser-human-input.js";
import { AUTOFILL_KEY } from "./native-browser-autofill.js";
import { WEBAUTHN_PROXY_KEY } from "./native-browser-webauthn-proxy.js";
import { SWEEPER_KEY } from "./native-browser-sweeper.js";
import { BACKGROUND_MODE_KEY } from "./native-browser-focus.js";
import {
  DEFAULT_HANDOFF_MODE,
  DEFAULT_HANDOFF_NOTIFICATIONS,
  HANDOFF_MODES,
  HANDOFF_MODE_KEY,
  HANDOFF_NOTIFICATIONS_KEY,
  handoffModeFromStored,
  handoffNotificationsFromStored,
} from "./native-browser-handoff-mode.js";
import { PARK_IDLE_MINUTES_KEY } from "./native-browser-park.js";
import { IMPLICIT_FEED_GUARD_KEY } from "./observe/implicit-feed.js";
import { adBlockEnabled } from "./adblock-filter.js";
import { AD_BLOCK_KEY } from "./engine-config.js";
import { resyncActiveAdBlockTabs } from "./native-browser-adblock.js";

// browser.settings(): read or change how agents look and run in this browser, when the user asks
// ("always use split view", "close idle tabs after half an hour"). Presentation and run settings
// only: blocked sites, the password manager and keys are never here. The engine registers its
// own; a host adds its own with registerSetting (a later registration of a name replaces it).

export interface EngineSetting {
  about: string;
  values?: unknown[];
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
}
const settings = new Map<string, EngineSetting>();

export function registerSetting(name: string, setting: EngineSetting): void {
  settings.set(name, setting);
}

export async function settingsCall(value: Record<string, unknown>): Promise<unknown> {
  const changes = value.settings === "set" ? (value.values as Record<string, unknown>) : {};
  for (const [name, wanted] of Object.entries(changes ?? {})) {
    const setting = settings.get(name);
    if (!setting)
      throw new Error(`UNKNOWN_SETTING: ${name}; known: ${[...settings.keys()].join(", ")}`);
    if (setting.values && !setting.values.includes(wanted))
      throw new Error(
        `INVALID_SETTING: ${name} takes ${setting.values.map((v) => JSON.stringify(v)).join(" | ")}`,
      );
    await setting.write(wanted);
  }
  const all: Record<string, unknown> = {};
  for (const [name, setting] of settings)
    all[name] = {
      value: await setting.read(),
      about: setting.about,
      ...(setting.values ? { values: setting.values } : {}),
    };
  return all;
}

function stored<T>(key: string, fallback: T): EngineSetting["read"] {
  return async () => {
    const all = (await chrome.storage.local.get(key).catch(() => ({}))) as Record<string, unknown>;
    return all[key] ?? fallback;
  };
}
function store(key: string): EngineSetting["write"] {
  return (value) => chrome.storage.local.set({ [key]: value });
}

export const IDLE_TAB_MINUTES_KEY = "browserkit-idle-tab-minutes";
export const HIDE_CURSOR_KEY = "browserkit-hide-agent-cursor";

registerSetting("tabGroups", {
  about:
    "How agents' tabs are grouped at the start of the tab strip, collapsed unless in use: one shared group for every agent, one per chat, or off",
  values: ["shared", "chat", "off"],
  read: async () =>
    (await agentTabGroupingEnabled())
      ? (await groupMode()) === "chat"
        ? "chat"
        : "shared"
      : "off",
  write: async (value) => {
    const enabled = value !== "off";
    await setAgentTabGrouping(enabled);
    if (!enabled) await writeTabMode("ungrouped");
    else {
      await chrome.storage.local.set({ [GROUP_MODE_KEY]: value });
      await writeTabMode(value === "chat" ? "per-agent-group" : "shared-group");
    }
  },
});
registerSetting("idleTabMinutes", {
  about:
    "Close agent tabs nobody touched for this many minutes (0: never). Tabs you already had open are never closed, only let go",
  values: [0, 10, 15, 30, 60],
  read: stored(IDLE_TAB_MINUTES_KEY, 15),
  write: store(IDLE_TAB_MINUTES_KEY),
});
registerSetting("parkIdleMinutes", {
  about:
    "Park (discard from memory, keeping the tab) owned background tabs nobody touched for this many minutes; the next interaction wakes them in the background (0: never)",
  values: [0, 5, 10, 15, 30],
  read: stored(PARK_IDLE_MINUTES_KEY, 0),
  write: store(PARK_IDLE_MINUTES_KEY),
});
registerSetting("humanLikeInput", {
  about:
    "Human-like mouse and typing: a curved pointer, eased scrolling and a real keystroke per character. Off is faster",
  values: [true, false],
  read: async () => humanLikeInputOn(await stored(HUMAN_LIKE_INPUT_KEY, false)()),
  write: async (value) => {
    const on = value === true;
    await chrome.storage.local.set({ [HUMAN_LIKE_INPUT_KEY]: on });
    applyHumanLikeInput(humanLikeInputOn(on));
  },
});
registerSetting("cursor", {
  about: "Show the agent's cursor on the pages it works on",
  values: ["shown", "hidden"],
  read: async () => ((await stored(HIDE_CURSOR_KEY, false)()) === true ? "hidden" : "shown"),
  write: (value) => chrome.storage.local.set({ [HIDE_CURSOR_KEY]: value === "hidden" }),
});
registerSetting("passwordManagerAutofill", {
  about:
    "Let Graft click the first suggestion in your own password-manager menu on a sign-in form, when Chrome lets Graft attach while the menu is open. Off unless you turn it on; it never reads a password",
  values: [true, false],
  read: stored(AUTOFILL_KEY, false),
  write: store(AUTOFILL_KEY),
});
registerSetting("webAuthenticationProxy", {
  about:
    "Opt in to Chrome's WebAuthn proxy so passkey/security-key requests in this browser can be relayed to a connected local Graft client. Off unless you turn it on; no credential is read or stored",
  values: [true, false],
  read: stored(WEBAUTHN_PROXY_KEY, false),
  write: store(WEBAUTHN_PROXY_KEY),
});
registerSetting("backgroundMode", {
  about:
    "Run in the background without stealing focus: a normal run's paste, typing, openTab and page.bringToFront() keep their tab in the background instead of pulling Chrome to the front. On by default. Only explicit focus opt-ins come forward: handoffMode=focus, a sign-in with bringToFront: true, and Work in front",
  values: [true, false],
  read: stored(BACKGROUND_MODE_KEY, true),
  write: store(BACKGROUND_MODE_KEY),
});
registerSetting("handoffMode", {
  about:
    "How a hand-off is presented: notify (default) keeps the tab in the background and shows the pending badge, popup list and optional privacy-safe desktop notification; focus is the explicit opt-in that brings the hand-off tab to the front; quiet is for unattended runs and returns a structured blocker without interrupting anyone",
  values: [...HANDOFF_MODES],
  read: async () => handoffModeFromStored(await stored(HANDOFF_MODE_KEY, DEFAULT_HANDOFF_MODE)()),
  write: async (value) => {
    if (!HANDOFF_MODES.includes(value as (typeof HANDOFF_MODES)[number]))
      throw new Error(`INVALID_SETTING: handoffMode takes ${HANDOFF_MODES.join(" | ")}`);
    await chrome.storage.local.set({ [HANDOFF_MODE_KEY]: value });
  },
});
registerSetting("handoffNotifications", {
  about:
    "Show a privacy-safe desktop notification (safe origin and plain reason only) when a background hand-off needs the user in notify mode; the badge and popup list always work. On by default",
  values: [true, false],
  read: async () =>
    handoffNotificationsFromStored(
      await stored(HANDOFF_NOTIFICATIONS_KEY, DEFAULT_HANDOFF_NOTIFICATIONS)(),
    ),
  write: store(HANDOFF_NOTIFICATIONS_KEY),
});
registerSetting("adBlock", {
  about:
    "Use the local ads and tracking blocker on agent tabs. On by default, using the cached standard filter rules; GRAFT_AD_BLOCK=0 or --no-ad-block turns it off for a run",
  values: [true, false],
  read: async () => adBlockEnabled(await stored(AD_BLOCK_KEY, true)()),
  write: async (value) => {
    await chrome.storage.local.set({ [AD_BLOCK_KEY]: value === true });
    await resyncActiveAdBlockTabs();
  },
});
registerSetting("implicitFeedGuard", {
  about:
    "Opt-in guard that surfaces route-triggered feed/timeline loads behind a dialog or settings-like route, and remembers destinations known to load feeds implicitly. Off by default",
  values: [true, false],
  read: stored(IMPLICIT_FEED_GUARD_KEY, false),
  write: store(IMPLICIT_FEED_GUARD_KEY),
});
registerSetting("overlaySweeper", {
  about:
    "After a blocked action, try closing an ordinary promo or tutorial. Never dismiss consent or other protected prompts. Off by default",
  values: [true, false],
  read: stored(SWEEPER_KEY, false),
  write: store(SWEEPER_KEY),
});
