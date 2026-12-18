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
  /** Request kind: auth / captcha / cliff-edge / handoff. */
  readonly kind?: string;
  /** Auth handoffs: exact account observed before control returns to the agent. */
  readonly expectedAccount?: string;
  /** Destructive handoffs: observable confirmation text/signal. */
  readonly confirmation?: string;
  readonly actionLabel?: string;
  /** HumanRequest id this lease belongs to, when it came from a request. */
  readonly requestId?: string;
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
  readonly kind?: string;
  readonly expectedAccount?: string;
  readonly confirmation?: string;
  readonly actionLabel?: string;
  readonly requestId?: string;
  readonly acquiredAt: number;
  readonly sessionId: string;
  readonly pausedKeys: readonly string[];
}

/** What the tab actually shows now (page URL/title, account text, confirmation text). */
export interface LeaseObservedState {
  url?: string;
  title?: string;
  account?: string;
  accounts?: readonly string[];
  confirmation?: string | boolean;
  text?: string;
}

export interface LeasePostconditionResult {
  ok: boolean;
  reason?: string;
}

function validLease(value: unknown): value is RemoteViewLease {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return validLeaseIdentity(record) && validLeaseState(record);
}

const LEASE_OPTIONAL_TEXT = [
  "expectedUrl",
  "expectedOrigin",
  "kind",
  "expectedAccount",
  "confirmation",
  "actionLabel",
  "requestId",
] as const;

function optionalLeaseTextsValid(record: Record<string, unknown>): boolean {
  return LEASE_OPTIONAL_TEXT.every(
    (key) => record[key] === undefined || typeof record[key] === "string",
  );
}

function validLeaseIdentity(record: Record<string, unknown>): boolean {
  if (!isBoundedText(record.targetKey, 500) || !isBoundedText(record.clientInstanceId, 500))
    return false;
  if (record.host !== undefined && !isBoundedText(record.host, 120)) return false;
  if (!isSafeTabId(record.tabId)) return false;
  if (typeof record.title !== "string" || typeof record.url !== "string") return false;
  return optionalLeaseTextsValid(record);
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
        ...(lease.kind ? { kind: lease.kind } : {}),
        ...(lease.expectedAccount ? { expectedAccount: lease.expectedAccount } : {}),
        ...(lease.confirmation ? { confirmation: lease.confirmation } : {}),
        ...(lease.actionLabel ? { actionLabel: lease.actionLabel } : {}),
        ...(lease.requestId ? { requestId: lease.requestId } : {}),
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
            ...(lease.kind ? { kind: lease.kind } : {}),
            ...(lease.expectedAccount ? { expectedAccount: lease.expectedAccount } : {}),
            ...(lease.confirmation ? { confirmation: lease.confirmation } : {}),
            ...(lease.actionLabel ? { actionLabel: lease.actionLabel } : {}),
            ...(lease.requestId ? { requestId: lease.requestId } : {}),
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

async function leaseTargetValid(
  session: Session,
  lease: RemoteViewLease,
  deps: {
    resolveTarget: RemoteViewHubDeps["resolveTarget"];
    hostName?: string | undefined;
    gate: RemoteViewHubDeps["gate"];
  },
  key: string,
): Promise<boolean> {
  if (lease.targetKey !== key || lease.tabId !== session.target.tabId) return false;
  if (lease.host && deps.hostName && lease.host !== deps.hostName) return false;
  if (!deps.gate.isPaused(key)) return false;
  const resolved = await resolveLeaseTarget(session, deps);
  if (!resolved) return false;
  if (resolved.target.clientInstanceId !== lease.clientInstanceId) return false;
  return targetIdentity(resolved.target) === key;
}

function tabAllowedForLease(
  tab: { browser?: string; profile?: string },
  session: Session,
  lease: RemoteViewLease,
): boolean {
  if (tab.browser && tab.browser !== lease.clientInstanceId) return false;
  return !(
    tab.profile &&
    session.allowedProfiles &&
    !session.allowedProfiles.includes(tab.profile)
  );
}

export async function recheckLeaseTarget(
  session: Session,
  lease: RemoteViewLease,
  deps: {
    resolveTarget: RemoteViewHubDeps["resolveTarget"];
    listTabs: RemoteViewHubDeps["listTabs"];
    gate: RemoteViewHubDeps["gate"];
    hostName?: string | undefined;
    observe?: (session: Session, lease: RemoteViewLease) => Promise<LeaseObservedState | undefined>;
  },
): Promise<boolean> {
  const key = targetIdentity(session.target);
  if (!(await leaseTargetValid(session, lease, deps, key))) return false;
  const tab = deps
    .listTabs(session.browserClientId)
    .find((item) => item.tabId === session.target.tabId);
  if (!tab || !tabAllowedForLease(tab, session, lease)) return false;
  const observed = (await deps.observe?.(session, lease)) ?? observedFromTab(tab);
  return checkLeasePostcondition(lease, observed).ok;
}

function observedFromTab(tab: {
  url: string;
  title?: string;
  account?: string;
  accounts?: readonly string[];
  confirmation?: string | boolean;
  text?: string;
}): LeaseObservedState {
  return {
    ...(tab.url ? { url: tab.url } : {}),
    ...(tab.title ? { title: tab.title } : {}),
    ...(tab.account ? { account: tab.account } : {}),
    ...(tab.accounts ? { accounts: tab.accounts } : {}),
    ...(tab.confirmation !== undefined ? { confirmation: tab.confirmation } : {}),
    ...(tab.text ? { text: tab.text } : {}),
  };
}

/** Type-specific handback postcondition: auth account, login redirects, destructive confirmation. */
export function checkLeasePostcondition(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
): LeasePostconditionResult {
  const kind = lease.kind ?? "handoff";
  const url = observed.url ?? "";
  const text = `${observed.title ?? ""}\n${observed.text ?? ""}`;
  if (kind === "auth") return authPostcondition(lease, observed, url, text);
  if (kind === "cliff-edge") return destructivePostcondition(lease, observed, url, text);
  return pagePostcondition(lease, url);
}

function accountObserved(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
  text: string,
): boolean {
  const expected = lease.expectedAccount?.trim().toLowerCase();
  if (!expected) return false;
  const candidates = [observed.account ?? "", ...(observed.accounts ?? [])]
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (candidates.some((value) => value === expected || value.includes(expected))) return true;
  return `${text}\n${url}`.toLowerCase().includes(expected);
}

function authPostcondition(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
  text: string,
): LeasePostconditionResult {
  if (lease.expectedAccount?.trim()) {
    if (!accountObserved(lease, observed, url, text))
      return { ok: false, reason: "expected account was not observed on the destination tab" };
    if (!isHttpUrl(url) && url) return { ok: false, reason: "destination tab left the web" };
    return { ok: true };
  }
  // No account declared: tolerate a legitimate login redirect within the same origin.
  if (!url) return { ok: true };
  if (!isHttpUrl(url)) return { ok: false, reason: "destination tab left the web" };
  return originMatches(url, lease.expectedOrigin ?? originOf(lease.expectedUrl ?? lease.url))
    ? { ok: true }
    : { ok: false, reason: "destination tab changed origin" };
}

const CONFIRMATION_PATTERN =
  /\b(confirmed|confirmation|success|succeeded|completed|submitted|saved|order placed|thank you|receipt)\b/i;

function confirmationObserved(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
  text: string,
): boolean {
  if (observed.confirmation === true) return true;
  const wanted = lease.confirmation?.trim().toLowerCase();
  const observedText =
    typeof observed.confirmation === "string" ? observed.confirmation.trim().toLowerCase() : "";
  const haystack = `${text}\n${url}`.toLowerCase();
  if (wanted)
    return observedText === wanted || observedText.includes(wanted) || haystack.includes(wanted);
  if (observedText) return true;
  const urlChanged = Boolean(url && lease.url && url !== lease.url);
  return urlChanged || CONFIRMATION_PATTERN.test(haystack);
}

function destructivePostcondition(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
  text: string,
): LeasePostconditionResult {
  if (url && !isHttpUrl(url)) return { ok: false, reason: "destination tab left the web" };
  const expectedOrigin = lease.expectedOrigin ?? originOf(lease.expectedUrl ?? lease.url);
  if (url && expectedOrigin && !originMatches(url, expectedOrigin))
    return { ok: false, reason: "destination tab changed origin" };
  if (confirmationObserved(lease, observed, url, text)) return { ok: true };
  return {
    ok: false,
    reason: lease.confirmation
      ? "expected confirmation was not observed"
      : "no observable confirmation of the destructive action",
  };
}

function pagePostcondition(lease: RemoteViewLease, url: string): LeasePostconditionResult {
  const expectedUrl = lease.expectedUrl ?? lease.url;
  if (url && expectedUrl && url !== expectedUrl)
    return { ok: false, reason: "destination tab changed page" };
  if (!originMatches(url, lease.expectedOrigin))
    return { ok: false, reason: "destination tab changed origin" };
  return { ok: true };
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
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

function originMatches(url: string, expectedOrigin: string | undefined): boolean {
  if (!url || !expectedOrigin) return true;
  try {
    return new URL(url).origin === expectedOrigin;
  } catch {
    return false;
  }
}

/** Releases a persisted lease when its viewer session is gone, after the same postcondition check. */
export function releaseLeaseWithoutSession(input: {
  lease: RemoteViewLease;
  listTabs: RemoteViewHubDeps["listTabs"];
  gate: RemoteViewHubDeps["gate"];
  deleteLease: (key: string) => void;
  save: () => void;
}): { released: boolean; detail?: string } {
  const { lease } = input;
  const tab = input.listTabs(lease.clientInstanceId).find((item) => item.tabId === lease.tabId);
  if (!tab) return { released: false, detail: "the request's tab is gone" };
  const verdict = checkLeasePostcondition(lease, observedFromTab(tab));
  if (!verdict.ok) return { released: false, detail: verdict.reason ?? "handback recheck failed" };
  for (const paused of lease.pausedKeys) input.gate.resume(paused);
  input.deleteLease(lease.targetKey);
  input.save();
  return { released: true };
}
