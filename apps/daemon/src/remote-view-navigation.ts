// Remote-view navigation helpers: URL bar navigation, history, reload, and explicit tab
// switching (including popups). Switching releases the old target, bumps target/viewport
// generations, resets screencast adaptation, and keeps the human lease attached to the active
// tab. Callers pass a narrow host adapter so the hub stays within the source size limits.
import { targetIdentity } from "./browser-control-values.js";
import type { HandoffCdpChannel, ResolvedHandoffTab } from "./tab-handoff.js";
import type { HandoffPauseGate } from "./tab-handoff-state.js";
import type { RemoteViewLease } from "./remote-view-lease.js";
import type { RemoteViewTab, Session } from "./remote-view-types.js";

function originOf(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

export interface RemoteViewNavigationHost {
  readonly cdp: HandoffCdpChannel;
  readonly gate: HandoffPauseGate;
  resolveTarget(tabId: number, browser?: string): Promise<ResolvedHandoffTab>;
  listTabs(browser?: string): RemoteViewTab[];
  now(): number;
  lease(key: string): RemoteViewLease | undefined;
  setLease(key: string, lease: RemoteViewLease): void;
  deleteLease(key: string): void;
  persistLeases(): boolean;
  stopCast(session: Session): void;
  startCast(session: Session): Promise<void>;
  sendState(session: Session): void;
  sendError(session: Session, message: string): void;
  tabAllowed(session: Session, tabId: number): boolean;
  reserveViewer(key: string, sessionId: string): boolean;
  releaseViewer(key: string, sessionId: string): void;
  updateLeaseState(session: Session): void;
}

export async function navigateTo(
  host: RemoteViewNavigationHost,
  session: Session,
  url: string,
): Promise<void> {
  try {
    await host.cdp.command(session.target, "Page.navigate", { url });
    if (session.locked) return;
    session.url = url;
    host.updateLeaseState(session);
    host.sendState(session);
  } catch {
    if (!session.locked) host.sendError(session, "navigation failed");
  }
}

export async function navigateHistory(
  host: RemoteViewNavigationHost,
  session: Session,
  delta: -1 | 1,
): Promise<void> {
  try {
    const history = await host.cdp.command(session.target, "Page.getNavigationHistory", {});
    if (session.locked) return;
    const entry = historyEntry(history, delta);
    if (!entry) return;
    await host.cdp.command(session.target, "Page.navigateToHistoryEntry", { entryId: entry.id });
    if (session.locked) return;
    if (entry.url !== undefined) session.url = entry.url;
    if (entry.title !== undefined) session.title = entry.title;
    host.updateLeaseState(session);
    host.sendState(session);
  } catch {
    if (!session.locked) host.sendError(session, "navigation failed");
  }
}

function historyEntry(
  history: unknown,
  delta: -1 | 1,
): { id: number; url?: string; title?: string } | undefined {
  const record = history && typeof history === "object" ? (history as Record<string, unknown>) : {};
  const index = record.currentIndex;
  const entries = Array.isArray(record.entries) ? record.entries : [];
  if (typeof index !== "number" || !Number.isInteger(index)) return undefined;
  const raw = entries[index + delta];
  if (!raw || typeof raw !== "object") return undefined;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.id !== "number" || !Number.isInteger(entry.id)) return undefined;
  return {
    id: entry.id,
    ...(typeof entry.url === "string" ? { url: entry.url } : {}),
    ...(typeof entry.title === "string" ? { title: entry.title } : {}),
  };
}

export async function reloadPage(host: RemoteViewNavigationHost, session: Session): Promise<void> {
  try {
    await host.cdp.command(session.target, "Page.reload", { ignoreCache: false });
    if (!session.locked) host.sendState(session);
  } catch {
    if (!session.locked) host.sendError(session, "reload failed");
  }
}

export async function switchRemoteTab(
  host: RemoteViewNavigationHost,
  session: Session,
  tabId: number,
): Promise<void> {
  if (switchBlocked(session)) return;
  if (session.target.tabId === tabId) return host.sendState(session);
  if (session.requestId)
    return host.sendError(session, "this request is pinned to its original tab");
  if (!host.tabAllowed(session, tabId)) return host.sendError(session, "tab unavailable");
  session.switching = true;
  try {
    const resolved = await resolveSwitchTarget(host, session, tabId);
    if (session.locked) return;
    if (!resolved) return host.sendError(session, "tab unavailable");
    const nextKey = targetIdentity(resolved.target);
    const nextLease = host.lease(nextKey);
    if (host.gate.isPaused(nextKey) || nextLease) return host.sendError(session, "tab is busy");
    if (!host.reserveViewer(nextKey, session.id))
      return host.sendError(session, "tab already in use");
    const previousKey = targetIdentity(session.target);
    const oldLease = host.lease(previousKey);
    moveSessionToTarget(host, session, resolved);
    host.releaseViewer(previousKey, session.id);
    const moved = await attachLeaseOnSwitch(host, session, tabId, oldLease, nextLease);
    if (!moved) return;
    await host.startCast(session);
    if (!session.locked) host.sendState(session);
  } finally {
    session.switching = false;
  }
}

function switchBlocked(session: Session): boolean {
  return session.switching || session.locked || session.draining;
}

async function resolveSwitchTarget(
  host: RemoteViewNavigationHost,
  session: Session,
  tabId: number,
): Promise<ResolvedHandoffTab | undefined> {
  let resolved: ResolvedHandoffTab;
  try {
    resolved = await host.resolveTarget(tabId, session.browserClientId);
  } catch {
    return undefined;
  }
  if (session.locked) return undefined;
  if (resolved.target.clientInstanceId !== session.browserClientId) return undefined;
  return resolved;
}

function moveSessionToTarget(
  host: RemoteViewNavigationHost,
  session: Session,
  resolved: ResolvedHandoffTab,
): void {
  const tabId = resolved.target.tabId;
  host.stopCast(session);
  host.cdp.release(session.target);
  session.target = resolved.target;
  session.chatId = resolved.chatId;
  session.title = resolved.title ?? "";
  const tab = host.listTabs(session.browserClientId).find((item) => item.tabId === tabId);
  if (tab) {
    session.title = tab.title || session.title;
    session.url = tab.url;
  }
  session.screencast.reset();
  session.targetGen += 1;
  session.viewportGen += 1;
  host.cdp.bind(session.target);
}

function leaseExpectationFields(
  session: Session,
  oldLease: RemoteViewLease | undefined,
): Partial<RemoteViewLease> {
  const entries: Array<[keyof RemoteViewLease, string | undefined]> = [
    ["kind", oldLease ? oldLease.kind : session.kind],
    ["expectedAccount", oldLease ? oldLease.expectedAccount : session.expectedAccount],
    ["confirmation", oldLease ? oldLease.confirmation : session.confirmation],
    ["actionLabel", oldLease ? oldLease.actionLabel : session.actionLabel],
    ["requestId", oldLease ? oldLease.requestId : session.requestId],
  ];
  const fields: Record<string, string> = {};
  for (const [key, value] of entries) if (value) fields[key] = value;
  return fields as Partial<RemoteViewLease>;
}

function leaseForSwitch(
  host: RemoteViewNavigationHost,
  session: Session,
  tabId: number,
  oldLease: RemoteViewLease | undefined,
  nextLease: RemoteViewLease | undefined,
  nextKey: string,
): RemoteViewLease {
  const expectedOrigin = originOf(session.url);
  return {
    targetKey: nextKey,
    ownerSubject: session.subject,
    surface: "remote-view",
    clientInstanceId: session.target.clientInstanceId,
    tabId,
    title: session.title,
    url: session.url,
    expectedUrl: session.url,
    ...(expectedOrigin ? { expectedOrigin } : {}),
    ...leaseExpectationFields(session, oldLease),
    acquiredAt: oldLease?.acquiredAt ?? host.now(),
    sessionId: session.id,
    pausedKeys: [
      ...new Set([...(oldLease?.pausedKeys ?? []), ...(nextLease?.pausedKeys ?? []), nextKey]),
    ],
  };
}

async function attachLeaseOnSwitch(
  host: RemoteViewNavigationHost,
  session: Session,
  tabId: number,
  oldLease: RemoteViewLease | undefined,
  nextLease: RemoteViewLease | undefined,
): Promise<boolean> {
  if (session.mode !== "user" && !nextLease) return true;
  const nextKey = targetIdentity(session.target);
  if (!host.gate.isPaused(nextKey) && !host.gate.begin(nextKey)) {
    host.sendError(session, "tab is busy");
    return false;
  }
  if (oldLease) host.deleteLease(oldLease.targetKey);
  host.setLease(nextKey, leaseForSwitch(host, session, tabId, oldLease, nextLease, nextKey));
  if (!host.persistLeases()) {
    host.deleteLease(nextKey);
    if (oldLease) host.setLease(oldLease.targetKey, oldLease);
    host.gate.resume(nextKey);
    session.mode = "agent";
    session.pausedBySession = false;
    host.sendError(session, "could not persist the lease on the new tab");
    return false;
  }
  session.mode = "user";
  session.pausedBySession = true;
  host.gate.viewerConnected(nextKey);
  return true;
}
