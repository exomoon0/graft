import {
  NativeSettingsRequestSchema,
  PERMISSION_MODE_KEY,
  PRIVATE_NETWORK_DEFAULT_PORTS,
  isPermissionMode,
  type AgentSettings,
} from "@graft/protocol";
import {
  applyHumanLikeInput,
  humanLikeInputOn,
} from "@browserkit/engine/native-browser-human-input";
import { AUTOFILL_KEY } from "@browserkit/engine/native-browser-autofill";
import { WEBAUTHN_PROXY_KEY } from "@browserkit/engine/native-browser-webauthn-proxy";
import { tabMode, writeTabMode } from "@browserkit/engine/native-browser-tab-mode";
import { setAgentTabGrouping } from "@browserkit/engine/native-browser-groups";
import { SWEEPER_KEY } from "@browserkit/engine/native-browser-sweeper";
import { PARK_IDLE_MINUTES_KEY } from "@browserkit/engine/native-browser-park";
import { IDLE_TAB_MINUTES_KEY } from "@browserkit/engine/native-browser-settings";
import { IMPLICIT_FEED_GUARD_KEY } from "@browserkit/engine/observe/implicit-feed";
import {
  BACKGROUND_MODE_KEY,
  backgroundModeFromStored,
} from "@browserkit/engine/native-browser-focus";
import {
  DEFAULT_HANDOFF_NOTIFICATIONS,
  HANDOFF_MODE_KEY,
  HANDOFF_NOTIFICATIONS_KEY,
  handoffModeFromStored,
  handoffNotificationsFromStored,
} from "@browserkit/engine/native-browser-handoff-mode";
import {
  AD_BLOCK_KEY,
  configureEngine,
  PRIVATE_NETWORK_KEY,
  PRIVATE_NETWORK_PORTS_KEY,
} from "@browserkit/engine/engine-config";
import {
  AGENT_IN_FRONT_KEY,
  HIDE_AGENT_CURSOR_KEY,
  HUMAN_LIKE_INPUT_KEY,
  NOTIFICATION_EVENTS_KEY,
  RECORD_AGENT_TABS_KEY,
  readAgentFlag,
} from "./agent-tab-view.js";

const IDLE_CHOICES = [0, 10, 15, 30, 60] as const;
const PARK_CHOICES = [0, 5, 10, 15, 30] as const;

// `graft settings` from the CLI: Core asks for the agent settings, changing them first if asked.
// Open settings and chat pages follow through chrome.storage. Screen recorders (Graft Recorder) rely
// on this to switch settings for a recording; keep it.
export function handleSettingsMessage(
  candidate: unknown,
  socket: WebSocket,
  onApplied?: (settings: AgentSettings) => void,
): boolean {
  const request = NativeSettingsRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId, set } = request.data;
  void applySettings(set ?? {})
    .then((settings) => {
      onApplied?.(settings);
      socket.send(JSON.stringify({ kind: "native.settings.result", requestId, settings }));
    })
    .catch(() => undefined);
  return true;
}

async function storedValue(key: string): Promise<unknown> {
  const stored = (await chrome.storage.local.get(key).catch(() => ({}))) as Record<string, unknown>;
  return stored[key];
}

async function readBoolean(key: string, fallback: boolean): Promise<boolean> {
  const value = await storedValue(key);
  return typeof value === "boolean" ? value : fallback;
}

function readChoice<T extends number>(value: unknown, choices: readonly T[], fallback: T): T {
  const number = Number(value);
  return (choices as readonly number[]).includes(number) ? (number as T) : fallback;
}

async function readPorts(): Promise<number[]> {
  const value = await storedValue(PRIVATE_NETWORK_PORTS_KEY);
  if (!Array.isArray(value)) return [...PRIVATE_NETWORK_DEFAULT_PORTS];
  return value.map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
}

type ExtensionSettingField = Exclude<keyof AgentSettings, "tabMode">;

const STORAGE_FIELDS: ReadonlyArray<readonly [ExtensionSettingField, string]> = [
  ["agentInFront", AGENT_IN_FRONT_KEY],
  ["hideAgentCursor", HIDE_AGENT_CURSOR_KEY],
  ["recordAgentTabs", RECORD_AGENT_TABS_KEY],
  ["humanLikeInput", HUMAN_LIKE_INPUT_KEY],
  ["passwordManagerAutofill", AUTOFILL_KEY],
  ["webAuthenticationProxy", WEBAUTHN_PROXY_KEY],
  ["permissionMode", PERMISSION_MODE_KEY],
  ["backgroundMode", BACKGROUND_MODE_KEY],
  ["handoffMode", HANDOFF_MODE_KEY],
  ["handoffNotifications", HANDOFF_NOTIFICATIONS_KEY],
  ["overlaySweeper", SWEEPER_KEY],
  ["implicitFeedGuard", IMPLICIT_FEED_GUARD_KEY],
  ["adBlock", AD_BLOCK_KEY],
  ["notificationEvents", NOTIFICATION_EVENTS_KEY],
  ["idleTabMinutes", IDLE_TAB_MINUTES_KEY],
  ["parkIdleMinutes", PARK_IDLE_MINUTES_KEY],
  ["privateNetwork", PRIVATE_NETWORK_KEY],
  ["privateNetworkPorts", PRIVATE_NETWORK_PORTS_KEY],
];

function storedSettingValue(field: ExtensionSettingField, value: unknown): unknown {
  if (field !== "privateNetworkPorts" || !Array.isArray(value)) return value;
  return value.filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
}

/** Keep the native worker’s live behavior and settings reply on the same storage readers. */
export function installProfileSettings(): void {
  configureEngine({
    agentInFront: () => readAgentFlag(AGENT_IN_FRONT_KEY),
    backgroundMode: readBackgroundMode,
    handoffMode: readHandoffMode,
    handoffNotifications: readHandoffNotifications,
    hideAgentCursor: () => readAgentFlag(HIDE_AGENT_CURSOR_KEY),
    recordAgentTabs: () => readAgentFlag(RECORD_AGENT_TABS_KEY),
    pageWritesLocked: async () => (await readPermissionMode()) === "read-only",
    privateNetwork: readPrivateNetwork,
    privateNetworkPorts: readPorts,
  });
}

async function readPermissionMode(): Promise<AgentSettings["permissionMode"]> {
  const storedMode = await storedValue(PERMISSION_MODE_KEY);
  return isPermissionMode(storedMode) ? storedMode : "guard";
}

async function readPrivateNetwork(): Promise<boolean> {
  // Older profile values were tested for truthiness by the engine. Preserve the shield.
  return Boolean(await storedValue(PRIVATE_NETWORK_KEY));
}

async function readBackgroundMode(): Promise<boolean> {
  return backgroundModeFromStored(await storedValue(BACKGROUND_MODE_KEY));
}

async function readHandoffMode(): Promise<AgentSettings["handoffMode"]> {
  return handoffModeFromStored(await storedValue(HANDOFF_MODE_KEY));
}

async function readHandoffNotifications(): Promise<boolean> {
  const value = await storedValue(HANDOFF_NOTIFICATIONS_KEY);
  return value === undefined
    ? DEFAULT_HANDOFF_NOTIFICATIONS
    : handoffNotificationsFromStored(value);
}

async function readAppliedSettings(): Promise<AgentSettings> {
  return {
    permissionMode: await readPermissionMode(),
    agentInFront: await readAgentFlag(AGENT_IN_FRONT_KEY),
    hideAgentCursor: await readAgentFlag(HIDE_AGENT_CURSOR_KEY),
    recordAgentTabs: await readAgentFlag(RECORD_AGENT_TABS_KEY),
    humanLikeInput: humanLikeInputOn(await readAgentFlag(HUMAN_LIKE_INPUT_KEY)),
    passwordManagerAutofill: await readAgentFlag(AUTOFILL_KEY),
    webAuthenticationProxy: await readAgentFlag(WEBAUTHN_PROXY_KEY),
    // Always resolved, never absent: an untouched profile reports the default shared-group.
    tabMode: await tabMode().catch(() => "shared-group" as const),
    backgroundMode: await readBackgroundMode(),
    handoffMode: await readHandoffMode(),
    handoffNotifications: await readHandoffNotifications(),
    overlaySweeper: await readBoolean(SWEEPER_KEY, false),
    implicitFeedGuard: await readBoolean(IMPLICIT_FEED_GUARD_KEY, false),
    adBlock: await readBoolean(AD_BLOCK_KEY, true),
    notificationEvents: await readAgentFlag(NOTIFICATION_EVENTS_KEY),
    idleTabMinutes: readChoice(await storedValue(IDLE_TAB_MINUTES_KEY), IDLE_CHOICES, 15),
    parkIdleMinutes: readChoice(await storedValue(PARK_IDLE_MINUTES_KEY), PARK_CHOICES, 0),
    privateNetwork: await readPrivateNetwork(),
    privateNetworkPorts: await readPorts(),
  };
}

async function applySettings(set: {
  [K in keyof AgentSettings]?: AgentSettings[K] | undefined;
}): Promise<AgentSettings> {
  const changes: Record<string, unknown> = {};
  for (const [field, storageKey] of STORAGE_FIELDS) {
    const value = set[field];
    if (value !== undefined) changes[storageKey] = storedSettingValue(field, value);
  }
  if (Object.keys(changes).length) await chrome.storage.local.set(changes);
  // tabMode writes its own keys (and the older keys it maps onto) through the engine leaf.
  // Grouping is off exactly when the mode is ungrouped, and turning it off releases existing tabs.
  if (set.tabMode !== undefined) {
    await setAgentTabGrouping(set.tabMode !== "ungrouped");
    await writeTabMode(set.tabMode);
  }
  if (set.humanLikeInput !== undefined) applyHumanLikeInput(humanLikeInputOn(set.humanLikeInput));
  return readAppliedSettings();
}
