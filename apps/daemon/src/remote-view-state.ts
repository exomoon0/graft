// Public state/summary builders for remote-view sessions, kept out of the hub so its lease,
// fencing and lifecycle code stays within the source size limit.
import type { HandoffViewport } from "./tab-handoff-input.js";
import type {
  RemoteViewSessionSummary,
  RemoteViewStateMessage,
  RemoteViewTab,
  Session,
  StateOverride,
} from "./remote-view-types.js";

export function sessionStateMessage(
  session: Session,
  input: {
    epoch: string;
    idleTimeoutMs: number;
    tabs: RemoteViewTab[];
    override?: StateOverride;
  },
): RemoteViewStateMessage {
  return {
    type: "state",
    state: input.override ?? (session.viewer?.isOpen() ? "live" : "waiting"),
    mode: session.mode,
    paused: session.pausedBySession,
    tabId: session.target.tabId,
    title: session.title,
    url: session.url,
    tabs: input.tabs,
    expiresAt: session.expiresAt,
    idleTimeoutMs: input.idleTimeoutMs,
    epoch: input.epoch,
    targetGen: session.targetGen,
    viewportGen: session.viewportGen,
    draining: session.draining,
  };
}

export function sessionSummary(session: Session): RemoteViewSessionSummary {
  return {
    sessionId: session.id,
    tabId: session.target.tabId,
    mode: session.mode,
    paused: session.pausedBySession,
    viewerConnected: Boolean(session.viewer?.isOpen()),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    expiresAt: session.expiresAt,
  };
}

export function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function sameViewport(left: HandoffViewport, right: HandoffViewport): boolean {
  const leftScale = left.deviceScaleFactor ?? 1;
  const rightScale = right.deviceScaleFactor ?? 1;
  return (
    Math.abs(left.width - right.width) < 1 &&
    Math.abs(left.height - right.height) < 1 &&
    Math.abs(leftScale - rightScale) < 0.01
  );
}

export function drainingError(action: { kind: string }): string {
  return action.kind === "takeover" ? "tab is busy" : "agent work is draining";
}
