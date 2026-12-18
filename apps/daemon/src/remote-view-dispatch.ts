// Viewer input dispatch helpers kept out of the hub so its lease/lifecycle code stays under the
// repository source limit. Parsing is pure; dispatch calls the hub's narrow callbacks.
import { hasRemoteViewScope } from "./remote-view-auth.js";
import { parseRemoteViewMessage } from "./remote-view-input.js";
import type { HandoffCdpChannel } from "./tab-handoff.js";
import {
  navigateHistory,
  navigateTo,
  reloadPage,
  switchRemoteTab,
  type RemoteViewNavigationHost,
} from "./remote-view-navigation.js";
import type { Session } from "./remote-view-types.js";

export function parseViewerActionFor(
  session: Session,
  raw: string,
  sendError: (message: string) => void,
): ReturnType<typeof parseRemoteViewMessage> | undefined {
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw) as unknown;
  } catch {
    sendError("invalid input");
    return undefined;
  }
  try {
    return parseRemoteViewMessage(candidate, session.viewport);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    sendError(message.startsWith("INVALID_REMOTE_VIEW_INPUT:") ? message : "invalid input");
    return undefined;
  }
}

export function dispatchInputFor(
  session: Session,
  commands: readonly { method: string; params: Record<string, unknown> }[],
  cdp: HandoffCdpChannel,
  sendError: (message: string) => void,
): void {
  if (!hasRemoteViewScope(session, "control")) return sendError("control required");
  for (const command of commands) cdp.fire(session.target, command.method, command.params);
}

export function dispatchControlFor(
  session: Session,
  action: Exclude<ReturnType<typeof parseRemoteViewMessage>, { kind: "input" | "ping" }>,
  hooks: {
    takeover: () => void;
    handback: () => void;
    navHost: () => RemoteViewNavigationHost;
    sendError: (message: string) => void;
  },
): void {
  if (action.kind === "takeover") return hooks.takeover();
  if (action.kind === "handback") return hooks.handback();
  if (action.kind === "tab-switch") {
    void switchRemoteTab(hooks.navHost(), session, action.tabId).catch(() => {
      if (!session.locked) hooks.sendError("tab switch failed");
    });
    return;
  }
  if (action.kind === "navigate") return void navigateTo(hooks.navHost(), session, action.url);
  if (action.kind === "back" || action.kind === "forward")
    return void navigateHistory(hooks.navHost(), session, action.kind === "back" ? -1 : 1);
  void reloadPage(hooks.navHost(), session);
}
