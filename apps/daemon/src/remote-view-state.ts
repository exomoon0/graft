// Public state/summary builders for remote-view sessions, kept out of the hub so its lease,
// fencing and lifecycle code stays within the source size limit.
import type { HandoffViewport } from "./tab-handoff-input.js";
import { originOf, profileAllowed } from "./remote-view-profile.js";
import type { RemoteViewPrincipal } from "./remote-view-auth.js";
import type { RemoteViewLease } from "./remote-view-lease.js";
import type {
  RemoteViewExpectations,
  RemoteViewHubDeps,
  RemoteViewSessionSummary,
  RemoteViewStateMessage,
  RemoteViewTab,
  RemoteViewViewerSocket,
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

export function tabsForPrincipal(
  deps: Pick<RemoteViewHubDeps, "listTabs">,
  principal: RemoteViewPrincipal,
  browser?: string,
): RemoteViewTab[] {
  return deps.listTabs(browser).filter((tab) => {
    if (principal.tabs && !principal.tabs.includes(tab.tabId)) return false;
    if (principal.profiles && !profileAllowed(principal.profiles, tab.browser ?? "", tab.profile))
      return false;
    return true;
  });
}

export function tabsForSession(
  deps: Pick<RemoteViewHubDeps, "listTabs">,
  session: Session,
): RemoteViewTab[] {
  return deps
    .listTabs(session.browserClientId)
    .filter((tab) => tabAllowed(deps, session, tab.tabId));
}

export function tabAllowed(
  deps: Pick<RemoteViewHubDeps, "listTabs">,
  session: Session,
  tabId: number,
): boolean {
  if (session.allowedTabs && !session.allowedTabs.includes(tabId)) return false;
  if (session.allowedProfiles && !profileAllowed(session.allowedProfiles, session.browserClientId))
    return false;
  return deps.listTabs(session.browserClientId).some((tab) => tab.tabId === tabId);
}

export function selectTab(
  tabs: RemoteViewTab[],
  requested: number | undefined,
): RemoteViewTab | undefined {
  if (requested !== undefined) {
    if (!Number.isSafeInteger(requested) || requested < 0) return undefined;
    return tabs.find((tab) => tab.tabId === requested);
  }
  return tabs.find((tab) => tab.active) ?? tabs[0];
}

export function expectationFields(
  expectations: RemoteViewExpectations | undefined,
): Partial<Session> {
  if (!expectations) return {};
  return {
    ...(expectations.kind ? { kind: expectations.kind } : {}),
    ...(expectations.expectedUrl ? { expectedUrl: expectations.expectedUrl } : {}),
    ...(expectations.expectedOrigin ? { expectedOrigin: expectations.expectedOrigin } : {}),
    ...(expectations.expectedAccount ? { expectedAccount: expectations.expectedAccount } : {}),
    ...(expectations.confirmation ? { confirmation: expectations.confirmation } : {}),
    ...(expectations.actionLabel ? { actionLabel: expectations.actionLabel } : {}),
    ...(expectations.requestId ? { requestId: expectations.requestId } : {}),
  };
}

export function leaseFromSession(
  session: Session,
  key: string,
  hostName: string | undefined,
  acquiredAt: number,
): RemoteViewLease {
  const expectedOrigin = session.expectedOrigin ?? originOf(session.url);
  return {
    targetKey: key,
    ownerSubject: session.subject,
    surface: "remote-view",
    ...(hostName ? { host: hostName } : {}),
    clientInstanceId: session.target.clientInstanceId,
    tabId: session.target.tabId,
    title: session.title,
    url: session.url,
    expectedUrl: session.expectedUrl ?? session.url,
    ...(expectedOrigin ? { expectedOrigin } : {}),
    ...(session.kind ? { kind: session.kind } : {}),
    ...(session.expectedAccount ? { expectedAccount: session.expectedAccount } : {}),
    ...(session.confirmation ? { confirmation: session.confirmation } : {}),
    ...(session.actionLabel ? { actionLabel: session.actionLabel } : {}),
    ...(session.requestId ? { requestId: session.requestId } : {}),
    acquiredAt,
    sessionId: session.id,
    pausedKeys: [key],
  };
}

/** A queued message from a replaced socket must not acquire the reconnected viewer's authority. */
export function currentViewerSession(
  session: Session | undefined,
  viewer: RemoteViewViewerSocket | undefined,
): Session | undefined {
  return session && !session.locked && (!viewer || session.viewer === viewer) ? session : undefined;
}
