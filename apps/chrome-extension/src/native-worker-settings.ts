import {
  NativeSettingsRequestSchema,
  PERMISSION_MODE_KEY,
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
import {
  AGENT_IN_FRONT_KEY,
  HIDE_AGENT_CURSOR_KEY,
  HUMAN_LIKE_INPUT_KEY,
  RECORD_AGENT_TABS_KEY,
  readAgentFlag,
} from "./agent-tab-view.js";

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

async function applySettings(set: {
  [K in keyof AgentSettings]?: AgentSettings[K] | undefined;
}): Promise<AgentSettings> {
  const changes: Record<string, unknown> = {};
  if (set.agentInFront !== undefined) changes[AGENT_IN_FRONT_KEY] = set.agentInFront;
  if (set.hideAgentCursor !== undefined) changes[HIDE_AGENT_CURSOR_KEY] = set.hideAgentCursor;
  if (set.recordAgentTabs !== undefined) changes[RECORD_AGENT_TABS_KEY] = set.recordAgentTabs;
  if (set.humanLikeInput !== undefined) changes[HUMAN_LIKE_INPUT_KEY] = set.humanLikeInput;
  if (set.passwordManagerAutofill !== undefined)
    changes[AUTOFILL_KEY] = set.passwordManagerAutofill;
  if (set.webAuthenticationProxy !== undefined)
    changes[WEBAUTHN_PROXY_KEY] = set.webAuthenticationProxy;
  if (set.permissionMode !== undefined) changes[PERMISSION_MODE_KEY] = set.permissionMode;
  if (Object.keys(changes).length) await chrome.storage.local.set(changes);
  // tabMode writes its own keys (and the older keys it maps onto) through the engine leaf.
  if (set.tabMode !== undefined) await writeTabMode(set.tabMode);
  if (set.humanLikeInput !== undefined) applyHumanLikeInput(humanLikeInputOn(set.humanLikeInput));
  const stored = (await chrome.storage.local.get(PERMISSION_MODE_KEY).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const storedMode = stored[PERMISSION_MODE_KEY];
  return {
    permissionMode: isPermissionMode(storedMode) ? storedMode : "guard",
    agentInFront: await readAgentFlag(AGENT_IN_FRONT_KEY),
    hideAgentCursor: await readAgentFlag(HIDE_AGENT_CURSOR_KEY),
    // Split screen is gone; the field stays in the CLI protocol and always reports thumbnails.
    agentTabView: "thumbnails",
    recordAgentTabs: await readAgentFlag(RECORD_AGENT_TABS_KEY),
    humanLikeInput: humanLikeInputOn(await readAgentFlag(HUMAN_LIKE_INPUT_KEY)),
    passwordManagerAutofill: await readAgentFlag(AUTOFILL_KEY),
    webAuthenticationProxy: await readAgentFlag(WEBAUTHN_PROXY_KEY),
    // Always resolved, never absent: an untouched profile reports the default shared-group.
    tabMode: await tabMode().catch(() => "shared-group" as const),
  };
}
