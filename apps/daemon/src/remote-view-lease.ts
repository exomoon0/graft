// Durable exclusive human lease: once a person takes over a tab, the pause on agent dispatch
// (for the tab and the rest of its browser profile) survives viewer disconnects, idle locks,
// revocation, and daemon restarts. Only an explicit human handback, after re-resolving the
// target and checking its state, releases the lease and resumes the agent. Leases contain no
// tokens, input, or frame data.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { targetIdentity } from "./browser-control-values.js";
import type { HandoffPauseGate } from "./tab-handoff-state.js";
import type { RemoteViewHubDeps, Session } from "./remote-view-types.js";

export interface RemoteViewLease {
  readonly targetKey: string;
  readonly host?: string;
  readonly clientInstanceId: string;
  readonly tabId: number;
  readonly title: string;
  readonly url: string;
  readonly expectedUrl?: string;
  readonly expectedOrigin?: string;
  readonly acquiredAt: number;
  readonly sessionId: string;
  /** Gate keys paused for this lease (the tab plus sibling tabs in the same profile). */
  readonly pausedKeys: string[];
}

export interface RemoteViewLeaseSnapshot {
  readonly targetKey: string;
  readonly host?: string;
  readonly clientInstanceId: string;
  readonly tabId: number;
  readonly title: string;
  readonly url: string;
  readonly expectedUrl?: string;
  readonly expectedOrigin?: string;
  readonly acquiredAt: number;
  readonly sessionId: string;
  readonly pausedKeys: readonly string[];
}

function validLease(value: unknown): value is RemoteViewLease {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return validLeaseIdentity(record) && validLeaseState(record);
}

function validLeaseIdentity(record: Record<string, unknown>): boolean {
  return (
    isBoundedText(record.targetKey, 500) &&
    (record.host === undefined || isBoundedText(record.host, 120)) &&
    isBoundedText(record.clientInstanceId, 500) &&
    isSafeTabId(record.tabId) &&
    typeof record.title === "string" &&
    typeof record.url === "string" &&
    (record.expectedUrl === undefined || typeof record.expectedUrl === "string") &&
    (record.expectedOrigin === undefined || typeof record.expectedOrigin === "string")
  );
}

function validLeaseState(record: Record<string, unknown>): boolean {
  return (
    typeof record.acquiredAt === "number" &&
    Number.isFinite(record.acquiredAt) &&
    isBoundedText(record.sessionId, 500) &&
    Array.isArray(record.pausedKeys) &&
    record.pausedKeys.every((key) => isBoundedText(key, 500))
  );
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isSafeTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Owner-only JSON file of active human leases. Writes are atomic (temp + rename) and mode 0600.
 * A missing or corrupt file reads as no leases; persistence failures never crash the daemon.
 */
export class RemoteViewLeaseStore {
  constructor(private readonly filePath?: string) {}

  load(): RemoteViewLease[] {
    if (!this.filePath) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(validLease).map((lease) => ({
        targetKey: lease.targetKey,
        ...(lease.host ? { host: lease.host } : {}),
        clientInstanceId: lease.clientInstanceId,
        tabId: lease.tabId,
        title: lease.title,
        url: lease.url,
        ...(lease.expectedUrl ? { expectedUrl: lease.expectedUrl } : {}),
        ...(lease.expectedOrigin ? { expectedOrigin: lease.expectedOrigin } : {}),
        acquiredAt: lease.acquiredAt,
        sessionId: lease.sessionId,
        pausedKeys: [...new Set(lease.pausedKeys)],
      }));
    } catch {
      return [];
    }
  }

  save(leases: readonly RemoteViewLease[]): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        JSON.stringify(
          leases.map((lease) => ({
            targetKey: lease.targetKey,
            ...(lease.host ? { host: lease.host } : {}),
            clientInstanceId: lease.clientInstanceId,
            tabId: lease.tabId,
            title: lease.title,
            url: lease.url,
            ...(lease.expectedUrl ? { expectedUrl: lease.expectedUrl } : {}),
            ...(lease.expectedOrigin ? { expectedOrigin: lease.expectedOrigin } : {}),
            acquiredAt: lease.acquiredAt,
            sessionId: lease.sessionId,
            pausedKeys: [...lease.pausedKeys],
          })),
          null,
          2,
        ),
        { mode: 0o600 },
      );
      renameSync(temporary, this.filePath);
    } catch {
      // A persistence failure must not drop the in-memory pause; the agent stays paused.
    }
  }
}

/** Loads persisted leases and re-pauses every key before any viewer reconnects. */
export function loadLeases(
  store: RemoteViewLeaseStore,
  gate: HandoffPauseGate,
): Map<string, RemoteViewLease> {
  const leases = new Map<string, RemoteViewLease>();
  for (const lease of store.load()) {
    for (const key of lease.pausedKeys) {
      if (!gate.isPaused(key)) gate.begin(key);
    }
    leases.set(lease.targetKey, lease);
  }
  return leases;
}

export function saveLeases(
  store: RemoteViewLeaseStore,
  leases: ReadonlyMap<string, RemoteViewLease>,
): void {
  store.save([...leases.values()]);
}

/** Keeps the persisted URL/title snapshot aligned with navigation while the lease is held. */
export function updateLeaseState(
  store: RemoteViewLeaseStore,
  leases: Map<string, RemoteViewLease>,
  session: Session,
): void {
  const key = targetIdentity(session.target);
  const lease = leases.get(key);
  if (!lease) return;
  leases.set(key, { ...lease, title: session.title, url: session.url });
  saveLeases(store, leases);
}

export function leaseKeys(
  leases: ReadonlyMap<string, RemoteViewLease>,
  session: Session,
): string[] {
  const lease = leases.get(targetIdentity(session.target));
  return lease ? [...lease.pausedKeys] : [];
}

export async function recheckLeaseTarget(
  session: Session,
  lease: RemoteViewLease,
  deps: {
    resolveTarget: RemoteViewHubDeps["resolveTarget"];
    listTabs: RemoteViewHubDeps["listTabs"];
    gate: RemoteViewHubDeps["gate"];
    hostName?: string | undefined;
  },
): Promise<boolean> {
  const key = targetIdentity(session.target);
  if (lease.targetKey !== key || lease.tabId !== session.target.tabId) return false;
  if (lease.host && deps.hostName && lease.host !== deps.hostName) return false;
  if (!deps.gate.isPaused(key)) return false;
  const resolved = await resolveLeaseTarget(session, deps);
  if (!resolved) return false;
  if (resolved.target.clientInstanceId !== lease.clientInstanceId) return false;
  if (targetIdentity(resolved.target) !== key) return false;
  const tab = deps
    .listTabs(session.browserClientId)
    .find((item) => item.tabId === session.target.tabId);
  return tab ? tabMatchesLease(tab, session, lease) : false;
}

async function resolveLeaseTarget(
  session: Session,
  deps: { resolveTarget: RemoteViewHubDeps["resolveTarget"] },
): Promise<Awaited<ReturnType<RemoteViewHubDeps["resolveTarget"]>> | undefined> {
  try {
    return await deps.resolveTarget(session.target.tabId, session.browserClientId);
  } catch {
    return undefined;
  }
}

function tabMatchesLease(
  tab: { browser?: string; profile?: string; url: string },
  session: Session,
  lease: RemoteViewLease,
): boolean {
  if (tab.browser && tab.browser !== lease.clientInstanceId) return false;
  if (tab.profile && session.allowedProfiles && !session.allowedProfiles.includes(tab.profile))
    return false;
  const expectedUrl = lease.expectedUrl ?? lease.url;
  if (tab.url && expectedUrl && tab.url !== expectedUrl) return false;
  return originMatches(tab.url, lease.expectedOrigin);
}

function originMatches(url: string, expectedOrigin: string | undefined): boolean {
  if (!url || !expectedOrigin) return true;
  try {
    return new URL(url).origin === expectedOrigin;
  } catch {
    return false;
  }
}
