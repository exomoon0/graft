// Durable exclusive human lease: once a person takes over a tab, the pause on agent dispatch
// (for the exact tab) survives viewer disconnects, idle locks,
// revocation, and daemon restarts. Only an explicit human handback, after re-resolving the
// target and checking its state, releases the lease and resumes the agent. Leases contain no
// tokens, input, or frame data.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { exactActiveAccount, isLoginDocument, type AccountDocument } from "@graft/protocol";
import { observeExactDocument } from "./site-account-observer.js";
import type { RemoteViewPrincipal } from "./remote-view-auth.js";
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
  /** Viewer authorization is separate from the request ID and its expiring link. */
  readonly ownerSubject?: string;
  readonly surface?: "relay" | "remote-view";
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
  signedIn?: boolean | "unknown";
  document?: AccountDocument;
  url?: string;
  title?: string;
  account?: string;
  accounts?: readonly string[];
  confirmation?: string | boolean;
  text?: string;
  /** Trusted reconciliation only: the human confirmed the request; never set from page text. */
  reconciled?: "human-confirmed";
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
  "ownerSubject",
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
  if (
    record.surface !== undefined &&
    record.surface !== "relay" &&
    record.surface !== "remote-view"
  )
    return false;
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
  constructor(readonly filePath?: string) {}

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
        ...(lease.ownerSubject ? { ownerSubject: lease.ownerSubject } : {}),
        ...(lease.surface ? { surface: lease.surface } : {}),
        acquiredAt: lease.acquiredAt,
        sessionId: lease.sessionId,
        pausedKeys: [...new Set(lease.pausedKeys)],
      }));
    } catch {
      return [];
    }
  }

  save(leases: readonly RemoteViewLease[]): boolean {
    if (!this.filePath) return true;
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
            ...(lease.ownerSubject ? { ownerSubject: lease.ownerSubject } : {}),
            ...(lease.surface ? { surface: lease.surface } : {}),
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
      return true;
    } catch {
      return false;
    }
  }
}

/** Both viewer URLs share the pause gate, so they must also share one durable lease table. */
export class HandoffLeaseBook {
  readonly leases = new Map<string, RemoteViewLease>();
  private readonly viewers = new Map<string, string>();
  store = new RemoteViewLeaseStore();

  constructor(readonly gate: HandoffPauseGate) {}

  configure(store?: RemoteViewLeaseStore): void {
    if (!store?.filePath || this.store.filePath) return;
    this.store = store;
    for (const [key, lease] of loadLeases(store, this.gate)) {
      if (!this.leases.has(key)) this.leases.set(key, lease);
    }
  }

  reserveViewer(key: string, viewerId: string): boolean {
    if (this.viewers.has(key)) return false;
    this.viewers.set(key, viewerId);
    return true;
  }

  releaseViewer(key: string, viewerId: string): void {
    if (this.viewers.get(key) === viewerId) this.viewers.delete(key);
  }

  save(): boolean {
    return saveLeases(this.store, this.leases);
  }

  acquire(lease: RemoteViewLease): boolean {
    if (this.leases.has(lease.targetKey) || !this.gate.isPaused(lease.targetKey)) return false;
    this.leases.set(lease.targetKey, lease);
    if (this.save()) return true;
    this.leases.delete(lease.targetKey);
    return false;
  }

  release(lease: RemoteViewLease): boolean {
    // The exact same lease must still be current after the asynchronous read.
    if (this.leases.get(lease.targetKey) !== lease) return false;
    this.leases.delete(lease.targetKey);
    if (!this.save()) {
      this.leases.set(lease.targetKey, lease);
      return false;
    }
    for (const key of lease.pausedKeys) this.gate.resume(key);
    return true;
  }
}

const books = new WeakMap<HandoffPauseGate, HandoffLeaseBook>();

export function handoffLeaseBook(
  gate: HandoffPauseGate,
  store?: RemoteViewLeaseStore,
): HandoffLeaseBook {
  let book = books.get(gate);
  if (!book) {
    book = new HandoffLeaseBook(gate);
    books.set(gate, book);
  }
  book.configure(store);
  return book;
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
): boolean {
  return store.save([...leases.values()]);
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
  return checkLeasePostcondition(lease, observed).ok && leaseTargetValid(session, lease, deps, key);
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
  if (kind === "auth") return authPostcondition(lease, observed, url);
  if (kind === "cliff-edge") return destructivePostcondition(lease, observed, url);
  return pagePostcondition(lease, url);
}

function authDocumentProblem(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
): string | undefined {
  if (
    !url ||
    observed.document?.tabId !== lease.tabId ||
    observed.document.url !== url ||
    isLoginDocument(url)
  )
    return "destination sign-in document was not verified";
  if (!originMatches(url, lease.expectedOrigin ?? originOf(lease.expectedUrl ?? lease.url)))
    return "destination tab changed origin";
  return undefined;
}

function authPostcondition(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
): LeasePostconditionResult {
  const problem = authDocumentProblem(lease, observed, url);
  if (problem) return { ok: false, reason: problem };
  const accountObserved = exactActiveAccount(
    { ...observed, signedIn: observed.signedIn ?? "unknown" },
    lease.expectedAccount ?? "",
  );
  // A site with no exact active-account marker (account-observation-unsupported) can still
  // reconcile: only the daemon's trusted human confirmation of the request releases it, never
  // page text, an arbitrary redirect or a boolean.
  const reconciled =
    observed.reconciled === "human-confirmed" && lease.kind === "auth" && Boolean(lease.requestId);
  if (accountObserved || reconciled) return { ok: true };
  return { ok: false, reason: "expected account was not observed on the destination tab" };
}

function confirmationObserved(lease: RemoteViewLease, observed: LeaseObservedState): boolean {
  const wanted = lease.confirmation?.trim();
  // Only task-specific evidence supplied by the reconciler can release a write.
  // Page text, an arbitrary redirect and a boolean are not evidence of the effect.
  return Boolean(
    wanted && typeof observed.confirmation === "string" && observed.confirmation.trim() === wanted,
  );
}

function destructivePostcondition(
  lease: RemoteViewLease,
  observed: LeaseObservedState,
  url: string,
): LeasePostconditionResult {
  if (url && !isHttpUrl(url)) return { ok: false, reason: "destination tab left the web" };
  const expectedOrigin = lease.expectedOrigin ?? originOf(lease.expectedUrl ?? lease.url);
  if (url && expectedOrigin && !originMatches(url, expectedOrigin))
    return { ok: false, reason: "destination tab changed origin" };
  if (confirmationObserved(lease, observed)) return { ok: true };
  return {
    ok: false,
    reason: lease.confirmation
      ? "expected confirmation was not observed"
      : "no observable confirmation of the destructive action",
  };
}

function pagePostcondition(lease: RemoteViewLease, url: string): LeasePostconditionResult {
  const expectedUrl = lease.expectedUrl ?? lease.url;
  if (expectedUrl && url !== expectedUrl)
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

/** Recovery uses the same target and verdict as live handback; stale tab ids are not proof. */
export async function releaseLeaseWithoutSession(input: {
  lease: RemoteViewLease;
  resolveTarget: RemoteViewHubDeps["resolveTarget"];
  listTabs: RemoteViewHubDeps["listTabs"];
  book: HandoffLeaseBook;
  observe?: () => Promise<LeaseObservedState | undefined>;
}): Promise<{ released: boolean; detail?: string }> {
  const { lease } = input;
  const current = async () =>
    input.resolveTarget(lease.tabId, lease.clientInstanceId).catch(() => undefined);
  const first = await current();
  if (!first || targetIdentity(first.target) !== lease.targetKey)
    return { released: false, detail: "the request's exact tab is gone" };
  const tab = input.listTabs(lease.clientInstanceId).find((item) => item.tabId === lease.tabId);
  if (!tab) return { released: false, detail: "the request's tab is gone" };
  const verdict = checkLeasePostcondition(lease, (await input.observe?.()) ?? observedFromTab(tab));
  if (!verdict.ok) return { released: false, detail: verdict.reason ?? "handback recheck failed" };
  const last = await current();
  if (!last || targetIdentity(last.target) !== lease.targetKey)
    return { released: false, detail: "the request's exact tab changed during handback" };
  if (!input.book.release(lease))
    return { released: false, detail: "the handback could not be committed" };
  return { released: true };
}

/** Adds the trusted human confirmation to an auth handback recheck's observed facts. */
export function observeWithReconciliation(
  deps: RemoteViewHubDeps,
  reconciled?: "human-confirmed",
): RemoteViewHubDeps {
  const observe = deps.observe;
  if (!observe || !reconciled) return deps;
  return {
    ...deps,
    observe: async (session, lease) => ({
      ...((await observe(session, lease)) ?? {}),
      reconciled,
    }),
  };
}

/** Request-scoped recovery: an auth lease may reconcile with the trusted human confirmation. */
export async function releaseRequestLeaseWithoutSession(input: {
  lease: RemoteViewLease;
  listTabs: RemoteViewHubDeps["listTabs"];
  resolveTarget: RemoteViewHubDeps["resolveTarget"];
  book: HandoffLeaseBook;
  observeHeld: () => Promise<LeaseObservedState | undefined>;
  reconciled?: "human-confirmed";
}): Promise<{ released: boolean; detail?: string }> {
  return releaseLeaseWithoutSession({
    lease: input.lease,
    listTabs: input.listTabs,
    resolveTarget: input.resolveTarget,
    book: input.book,
    ...(input.lease.kind === "auth"
      ? {
          observe: async () => ({
            ...((await input.observeHeld()) ?? {}),
            ...(input.reconciled ? { reconciled: input.reconciled } : {}),
          }),
        }
      : {}),
  });
}

/** Request-scoped recovery without a live session, including the handback notification. */
export async function releaseRequestLease(input: {
  lease: RemoteViewLease;
  deps: RemoteViewHubDeps;
  book: HandoffLeaseBook;
  reconciled?: "human-confirmed";
}): Promise<{ released: boolean; detail?: string }> {
  const result = await releaseRequestLeaseWithoutSession({
    lease: input.lease,
    listTabs: input.deps.listTabs,
    resolveTarget: input.deps.resolveTarget,
    book: input.book,
    observeHeld: () => observeHeldTab(input.deps, input.lease),
    ...(input.reconciled ? { reconciled: input.reconciled } : {}),
  });
  if (result.released) notifyAuthHandback(input.deps, input.lease);
  return result;
}

export function mayAdoptLease(
  lease: RemoteViewLease,
  principal: RemoteViewPrincipal,
  requestId?: string,
): boolean {
  return (
    lease.surface !== "relay" &&
    principal.scopes.has("control") &&
    lease.requestId === requestId &&
    (lease.ownerSubject === principal.subject ||
      (!lease.ownerSubject && Boolean(requestId) && principal.subject === "request:" + requestId))
  );
}

export async function observeHeldTab(
  deps: RemoteViewHubDeps,
  lease: RemoteViewLease,
): Promise<LeaseObservedState | undefined> {
  const target = await deps
    .resolveTarget(lease.tabId, lease.clientInstanceId)
    .catch(() => undefined);
  if (!target || targetIdentity(target.target) !== lease.targetKey) return undefined;
  return observeExactDocument(lease.tabId, (method, params) =>
    deps.cdp.command(target.target, method, params),
  ).catch(() => undefined);
}

export function notifyAuthHandback(deps: RemoteViewHubDeps, lease: RemoteViewLease): void {
  if (lease.kind !== "auth" || !lease.requestId || !deps.onAuthHandback) return;
  const origin = lease.expectedOrigin ?? originOf(lease.expectedUrl ?? lease.url);
  const hostname = origin ? new URL(origin).hostname : undefined;
  try {
    deps.onAuthHandback({
      requestId: lease.requestId,
      browser: lease.clientInstanceId,
      ...(hostname ? { hostname } : {}),
    });
  } catch {
    // The lease is already released. Notification errors cannot undo the verified handback.
  }
}
