// `core.carryover`: scoped, explicitly approved per-site session carryover between two daemons.
// prepare (destination key + approval/scope checks) -> export (local scoped CDP export sealed in
// an ephemeral AES-256-GCM envelope) -> import (destination CDP import, reload, truthful account
// observation, automatic Layer 2 live hand-off fallback on DBSC/rejection/2FA). No plaintext
// cookie/storage value ever leaves the daemon or enters a receipt/log.
import { randomUUID, type KeyObject } from "node:crypto";
import type { AttentionEntry } from "./attention-queue.js";
import type { BrowserControlService } from "./browser-control-service.js";
import {
  CARRYOVER_MAX_SESSIONS,
  CARRYOVER_PREPARE_TTL_MS,
  CoreCarryoverRequestSchema,
  CarryoverBindingSchema,
  CarryoverExportResultSchema,
  CarryoverPrepareResultSchema,
  CarryoverReceiptSchema,
  scrubSecretText,
  type CarryoverBinding,
  type CarryoverFallbackReason,
  type CarryoverObserved,
  type CarryoverSummary,
  type CoreCarryoverRequest,
} from "@graft/protocol";
import { WebSocket } from "ws";
import { CarryoverError, carryoverErrorText } from "./carryover-errors.js";
import {
  assertEphemeralPublicKey,
  createEphemeralKeyPair,
  openCarryover,
  sealCarryover,
} from "./carryover-envelope.js";
import {
  assertCarryoverPolicyAllows,
  readDaemonCarryoverPolicy,
  type DaemonCarryoverPolicy,
} from "./carryover-policy.js";
import { profileAuthorizationError } from "./remote-profile-auth.js";
import { createCarryoverRuntime, type CarryoverRuntime } from "./site-carryover-runtime.js";
import { evaluateCarryoverOutcome } from "./site-carryover-outcome.js";
import {
  buildCarryoverScope,
  filterCarryoverBundle,
  siteMatchesHost,
  siteMatchesUrl,
  type CarryoverScope,
} from "./site-carryover-scope.js";
import { summarizeSessionBundle } from "./session-bundle.js";

export interface CarryoverWaiting {
  sync(): void;
  queue: { get(id: string): AttentionEntry | undefined };
  resolve(id: string, answer?: "done" | "cancelled"): boolean;
}

export interface CoreCarryoverDeps {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  waiting?: CarryoverWaiting;
  allowedProfiles?: readonly string[];
  runtime?: CarryoverRuntime;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  isConnected?: () => boolean;
}

interface PreparedSession {
  sessionId: string;
  privateKey: KeyObject;
  publicKey: string;
  binding: CarryoverBinding;
  expiresAt: number;
  targetHost: string;
  profile: string;
  tabId?: number;
  isConnected?: (() => boolean) | undefined;
}

const preparedSessions = new Map<string, PreparedSession>();

function sessionKey(directory: string, sessionId: string): string {
  return `${directory}\u0000${sessionId}`;
}

function pruneSessions(directory: string, now: number): void {
  for (const [key, session] of preparedSessions)
    if (
      key.startsWith(`${directory}\u0000`) &&
      (session.expiresAt <= now || session.isConnected?.() === false)
    )
      preparedSessions.delete(key);
}

function requireApproval(request: CoreCarryoverRequest): void {
  if (request.approve !== true)
    throw new CarryoverError(
      "CARRYOVER_APPROVAL_REQUIRED",
      "explicit approval is required for every scoped carryover step",
    );
}

function requireString(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", `${label} is required`);
  return text;
}

function accountMatches(expected: string | undefined, wanted: string): boolean {
  if (!expected?.trim()) return true;
  return expected.trim().toLowerCase() === wanted.trim().toLowerCase();
}

function entryAccountMatches(entry: AttentionEntry, account: string): boolean {
  const expectedAccount = entry.expected?.account ?? entry.request?.expected?.account;
  return accountMatches(expectedAccount, account);
}

function entrySiteMatches(entry: AttentionEntry, scope: CarryoverScope): boolean {
  const originHost = (() => {
    try {
      return new URL(entry.expected?.origin ?? entry.url).hostname;
    } catch {
      return "";
    }
  })();
  return siteMatchesUrl(scope.host, entry.url) || siteMatchesHost(scope.host, originHost);
}

function entryProfileMatches(entry: AttentionEntry, profile: string): boolean {
  return (
    profile === (entry.profile ?? entry.clientInstanceId) ||
    entry.clientInstanceId === profile ||
    entry.clientInstanceId.startsWith(profile) ||
    entry.profile === profile
  );
}

function entryMatchesScope(
  entry: AttentionEntry,
  scope: CarryoverScope,
  account: string,
  profile: string,
): void {
  if (entry.kind !== "auth")
    throw new CarryoverError(
      "CARRYOVER_SCOPE_MISMATCH",
      "carryover needs an auth sign-in request (kind auth)",
    );
  if (!entryAccountMatches(entry, account))
    throw new CarryoverError(
      "CARRYOVER_SCOPE_MISMATCH",
      "the approved account does not match the waiting request",
    );
  if (!entrySiteMatches(entry, scope))
    throw new CarryoverError(
      "CARRYOVER_SCOPE_MISMATCH",
      "the waiting request is for a different site",
    );
  if (!entryProfileMatches(entry, profile))
    throw new CarryoverError(
      "CARRYOVER_SCOPE_MISMATCH",
      "the target profile does not match the waiting request",
    );
}

function waitingEntry(deps: CoreCarryoverDeps, approvalId: string, now: number): AttentionEntry {
  const waiting = deps.waiting;
  if (!waiting)
    throw new CarryoverError(
      "CARRYOVER_REQUEST_NOT_WAITING",
      "the request queue is not running on this host",
    );
  waiting.sync();
  const entry = waiting.queue.get(approvalId);
  if (!entry)
    throw new CarryoverError(
      "CARRYOVER_REQUEST_NOT_WAITING",
      `no waiting HumanRequest matches ${approvalId}`,
    );
  if (entry.expiresAt && Date.parse(entry.expiresAt) <= now)
    throw new CarryoverError("CARRYOVER_REQUEST_NOT_WAITING", "the approved request has expired");
  return entry;
}

function scopeFor(policy: DaemonCarryoverPolicy, site: string, account: string): CarryoverScope {
  return buildCarryoverScope({ site, account, excludedSites: policy.excludedSites });
}

function assertPolicy(
  policy: DaemonCarryoverPolicy,
  scope: CarryoverScope,
  host: string,
  profile: string,
): void {
  assertCarryoverPolicyAllows({ policy, scope, host, profile });
  if (policy.policy === "ask")
    throw new CarryoverError(
      "CARRYOVER_APPROVAL_REQUIRED",
      "a caller flag is not human approval; use the private sign-in hand-off",
    );
}

function preparedFor(directory: string, sessionId: string, now: number): PreparedSession {
  const key = sessionKey(directory, sessionId);
  const session = preparedSessions.get(key);
  if (!session)
    throw new CarryoverError("CARRYOVER_SESSION_UNKNOWN", "no prepared carryover session");
  if (session.expiresAt <= now || session.isConnected?.() === false) {
    preparedSessions.delete(key);
    throw new CarryoverError("CARRYOVER_SESSION_EXPIRED", "the carryover session has expired");
  }
  return session;
}

async function prepareAction(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
): Promise<unknown> {
  requireApproval(request);
  const now = (deps.now ?? Date.now)();
  const approvalId = requireString(request.approvalId, "approvalId");
  const site = requireString(request.site, "site");
  const account = requireString(request.account, "account");
  const entry = waitingEntry(deps, approvalId, now);
  const profile = requireString(
    request.targetProfile ?? request.profile ?? entry.profile ?? entry.clientInstanceId,
    "target profile",
  );
  const authError = profileAuthorizationError(deps.allowedProfiles, profile);
  if (authError) throw new Error(authError);
  const policy = await readDaemonCarryoverPolicy(deps.directory, deps.env);
  const scope = scopeFor(policy, site, account);
  entryMatchesScope(entry, scope, account, profile);
  assertPolicy(policy, scope, request.host ?? deps.hostName, profile);
  pruneSessions(deps.directory, now);
  const active = [...preparedSessions.keys()].filter((key) =>
    key.startsWith(`${deps.directory}\u0000`),
  ).length;
  if (active >= CARRYOVER_MAX_SESSIONS)
    throw new CarryoverError("CARRYOVER_BOUNDS", "too many prepared carryover sessions are open");
  const ephemeral = createEphemeralKeyPair();
  const sessionId = randomUUID();
  const binding = CarryoverBindingSchema.parse({
    version: 1,
    operation: "site-carryover",
    host: deps.hostName,
    profile,
    site: scope.site,
    account,
    requestId: approvalId,
  });
  const expiresAt = now + CARRYOVER_PREPARE_TTL_MS;
  preparedSessions.set(sessionKey(deps.directory, sessionId), {
    sessionId,
    privateKey: ephemeral.privateKey,
    publicKey: ephemeral.publicKey,
    binding,
    expiresAt,
    targetHost: deps.hostName,
    profile,
    isConnected: deps.isConnected,
    ...(Number.isSafeInteger(entry.tabId) ? { tabId: entry.tabId } : {}),
  });
  return CarryoverPrepareResultSchema.parse({
    sessionId,
    publicKey: ephemeral.publicKey,
    binding,
    expiresAt,
    targetHost: deps.hostName,
    profile,
    tabId: entry.tabId,
  });
}

function exportBinding(
  request: CoreCarryoverRequest,
  site: string,
  account: string,
): CarryoverBinding {
  const binding = CarryoverBindingSchema.parse(request.binding);
  if (binding.site !== site || binding.account !== account)
    throw new CarryoverError(
      "CARRYOVER_SCOPE_MISMATCH",
      "export binding does not match the approved site/account",
    );
  if (request.approvalId && request.approvalId !== binding.requestId)
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "export approval id mismatch");
  return binding;
}

async function exportPolicyScope(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
  binding: CarryoverBinding,
  site: string,
  account: string,
): Promise<CarryoverScope> {
  const policy = await readDaemonCarryoverPolicy(deps.directory, deps.env);
  const scope = scopeFor(policy, site, account);
  assertPolicy(
    policy,
    scope,
    deps.hostName,
    requireString(request.sourceProfile ?? request.profile, "source profile"),
  );
  assertPolicy(policy, scope, binding.host, binding.profile);
  return scope;
}

async function exportAction(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
): Promise<unknown> {
  requireApproval(request);
  const sourceProfile = requireString(request.sourceProfile ?? request.profile, "source profile");
  const denied = profileAuthorizationError(deps.allowedProfiles, sourceProfile);
  if (denied) throw new Error(denied);
  const site = requireString(request.site, "site");
  const account = requireString(request.account, "account");
  const binding = exportBinding(request, site, account);
  assertEphemeralPublicKey(request.publicKey);
  const scope = await exportPolicyScope(request, deps, binding, site, account);
  const runtime = deps.runtime ?? createCarryoverRuntime(deps.browser, deps.directory);
  const exported = await runtime.exportScoped({
    scope,
    profile: sourceProfile,
    ...(request.tabId !== undefined ? { tabId: request.tabId } : {}),
  });
  const filtered = filterCarryoverBundle(exported.bundle, scope);
  const counts = summarizeSessionBundle(filtered.bundle);
  if (!counts.cookieCount && !counts.localStorageEntries && !counts.sessionStorageEntries)
    throw new CarryoverError(
      "CARRYOVER_SOURCE_EMPTY",
      `no scoped cookies or storage were found for ${scope.site}`,
    );
  const sealed = sealCarryover({
    bundle: filtered.bundle,
    binding,
    peerPublicKey: request.publicKey ?? "",
    createdAt: (deps.now ?? Date.now)(),
  });
  return CarryoverExportResultSchema.parse({
    publicKey: sealed.envelope.publicKey,
    envelope: sealed.envelope,
    binding,
    summary: {
      ...sealed.summary,
      skippedCookies: filtered.skippedCookies,
    },
  });
}

function bindingMatchesPrepared(binding: CarryoverBinding, prepared: PreparedSession): void {
  if (
    binding.host !== prepared.binding.host ||
    binding.profile !== prepared.binding.profile ||
    binding.site !== prepared.binding.site ||
    binding.account !== prepared.binding.account ||
    binding.requestId !== prepared.binding.requestId ||
    binding.operation !== prepared.binding.operation
  )
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "import binding mismatch");
}

type ImportedCarryover = Awaited<ReturnType<CarryoverRuntime["importScoped"]>>;

async function importScopeFor(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
  binding: CarryoverBinding,
  prepared: PreparedSession,
): Promise<CarryoverScope> {
  const authError = profileAuthorizationError(deps.allowedProfiles, prepared.profile);
  if (authError) throw new Error(authError);
  const policy = await readDaemonCarryoverPolicy(deps.directory, deps.env);
  const scope = scopeFor(policy, binding.site, binding.account);
  assertPolicy(policy, scope, request.host ?? binding.host, binding.profile);
  return scope;
}

function revalidatePrepared(
  deps: CoreCarryoverDeps,
  prepared: PreparedSession,
  scope: CarryoverScope,
): void {
  const now = (deps.now ?? Date.now)();
  if (
    prepared.expiresAt <= now ||
    deps.isConnected?.() === false ||
    prepared.isConnected?.() === false
  )
    throw new CarryoverError(
      "CARRYOVER_REQUEST_NOT_WAITING",
      "the authority expired or its connection closed",
    );
  const waiting = waitingEntry(deps, prepared.binding.requestId, now);
  entryMatchesScope(waiting, scope, prepared.binding.account, prepared.profile);
  if (prepared.tabId === undefined || waiting.tabId !== prepared.tabId)
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "the waiting request changed tabs");
  const denied = profileAuthorizationError(deps.allowedProfiles, prepared.profile);
  if (denied) throw new Error(denied);
}

async function importOrFallback(
  deps: CoreCarryoverDeps,
  runtime: CarryoverRuntime,
  prepared: PreparedSession,
  scope: CarryoverScope,
  filtered: ReturnType<typeof filterCarryoverBundle>,
): Promise<{ imported: ImportedCarryover } | { fallback: unknown }> {
  revalidatePrepared(deps, prepared, scope);
  try {
    const imported = await runtime.importScoped({
      scope,
      profile: prepared.profile,
      ...(prepared.tabId !== undefined ? { tabId: prepared.tabId } : {}),
      bundle: filtered.bundle,
      revalidate: () => revalidatePrepared(deps, prepared, scope),
    });
    return { imported };
  } catch (error) {
    if (
      error instanceof CarryoverError &&
      [
        "CARRYOVER_SOURCE_EMPTY",
        "CARRYOVER_REQUEST_NOT_WAITING",
        "CARRYOVER_SCOPE_MISMATCH",
        "UNSUPPORTED_CARRYOVER",
      ].includes(error.code)
    )
      throw error;
    revalidatePrepared(deps, prepared, scope);
    return {
      fallback: await fallbackReceipt(
        deps,
        runtime,
        prepared,
        { summary: summaryOfBundle(filtered.bundle), observed: undefined },
        "cookies-rejected",
      ),
    };
  }
}

async function importAction(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
): Promise<unknown> {
  requireApproval(request);
  const now = (deps.now ?? Date.now)();
  const sessionId = requireString(request.sessionId, "sessionId");
  const binding = CarryoverBindingSchema.parse(request.binding);
  const prepared = preparedFor(deps.directory, sessionId, now);
  preparedSessions.delete(sessionKey(deps.directory, sessionId));
  bindingMatchesPrepared(binding, prepared);
  if (binding.host !== deps.hostName)
    throw new CarryoverError("CARRYOVER_SCOPE_MISMATCH", "import belongs to another host");
  const scope = await importScopeFor(request, deps, binding, prepared);
  const opened = openCarryover({
    envelope: request.envelope,
    binding: prepared.binding,
    privateKey: prepared.privateKey,
  });
  const filtered = filterCarryoverBundle(opened.bundle, scope);
  const runtime = deps.runtime ?? createCarryoverRuntime(deps.browser, deps.directory);
  const outcome = await importOrFallback(deps, runtime, prepared, scope, filtered);
  if ("fallback" in outcome) return outcome.fallback;
  const imported = outcome.imported;
  const verification = evaluateCarryoverOutcome({
    observed: imported.observed,
    expectedAccount: prepared.binding.account,
    expectedTabId: prepared.tabId,
    dbscDetected: imported.dbscDetected,
  });
  revalidatePrepared(deps, prepared, scope);
  if (verification.outcome === "verified-signed-in") {
    const resolved = deps.waiting?.resolve(prepared.binding.requestId, "done") ?? false;
    if (!resolved)
      throw new CarryoverError(
        "CARRYOVER_REQUEST_NOT_WAITING",
        "the request could not be resolved; no work resumed",
      );
    return CarryoverReceiptSchema.parse({
      version: 1,
      ok: true,
      operation: "site-carryover",
      outcome: "verified-signed-in",
      binding: prepared.binding,
      summary: imported.summary,
      observed: imported.observed,
      ...(verification.verifiedAccount ? { verifiedAccount: verification.verifiedAccount } : {}),
      requestResolved: resolved,
    });
  }
  return fallbackReceipt(
    deps,
    runtime,
    prepared,
    imported,
    verification.reason ?? "observation-unknown",
  );
}

function summaryOfBundle(bundle: {
  origins: Array<{ localStorage: Record<string, string>; sessionStorage: Record<string, string> }>;
  cookies: unknown[];
}): CarryoverSummary {
  let localStorageEntries = 0;
  let sessionStorageEntries = 0;
  for (const origin of bundle.origins) {
    localStorageEntries += Object.keys(origin.localStorage).length;
    sessionStorageEntries += Object.keys(origin.sessionStorage).length;
  }
  return {
    origins: bundle.origins.length,
    cookies: bundle.cookies.length,
    localStorageEntries,
    sessionStorageEntries,
    importedCookies: 0,
  };
}

async function fallbackReceipt(
  deps: CoreCarryoverDeps,
  runtime: CarryoverRuntime,
  prepared: PreparedSession,
  imported: { summary: CarryoverSummary; observed?: CarryoverObserved | undefined },
  reason: CarryoverFallbackReason,
): Promise<unknown> {
  const live = await runtime.fallbackLiveHandoff({
    profile: prepared.profile,
    ...(prepared.tabId !== undefined ? { tabId: prepared.tabId } : {}),
    requestId: prepared.binding.requestId,
    reason,
  });
  return CarryoverReceiptSchema.parse({
    version: 1,
    ok: false,
    operation: "site-carryover",
    outcome: "fallback",
    binding: prepared.binding,
    summary: imported.summary,
    ...(imported.observed ? { observed: imported.observed } : {}),
    fallback: {
      kind: "live-handoff",
      reason,
      ...(live.url ? { url: live.url } : {}),
      ...(live.handoffId ? { handoffId: live.handoffId } : {}),
      ...(live.expiresAt !== undefined ? { expiresAt: live.expiresAt } : {}),
      requestPath: live.requestPath ?? `/remote-view/requests/${prepared.binding.requestId}`,
      ...(live.detail ? { detail: scrubSecretText(live.detail).slice(0, 500) } : {}),
    },
    detail: live.url
      ? `carried session was not verified (${reason}); a live hand-off link was created`
      : `carried session was not verified (${reason}); no live hand-off link was created`,
  });
}

async function runCarryover(
  request: CoreCarryoverRequest,
  deps: CoreCarryoverDeps,
): Promise<unknown> {
  if (request.action === "prepare") return prepareAction(request, deps);
  if (request.action === "export") return exportAction(request, deps);
  return importAction(request, deps);
}

function send(socket: WebSocket, body: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body));
}

function errorText(error: unknown): string {
  return scrubSecretText(carryoverErrorText(error)).slice(0, 2000);
}

/** Handles one `core.carryover` request over the authenticated Core socket. */
export function handleCoreCarryover(
  socket: WebSocket,
  candidate: unknown,
  deps: CoreCarryoverDeps,
): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const raw = candidate as Record<string, unknown>;
  if (raw.kind !== "core.carryover") return false;
  const requestId = typeof raw.requestId === "string" ? raw.requestId : "";
  const parsed = CoreCarryoverRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    send(socket, {
      kind: "core.carryover.result",
      requestId,
      ok: false,
      error: errorText(
        `INVALID_INPUT: ${parsed.error.issues.map((issue) => issue.path.join(".") || issue.message).join("; ")}`,
      ),
    });
    return true;
  }
  const request = parsed.data;
  void runCarryover(request, {
    ...deps,
    isConnected: () => socket.readyState === WebSocket.OPEN,
  }).then(
    (result) =>
      send(socket, {
        kind: "core.carryover.result",
        requestId: request.requestId,
        ok: true,
        action: request.action,
        result,
      }),
    (error: unknown) =>
      send(socket, {
        kind: "core.carryover.result",
        requestId: request.requestId,
        ok: false,
        action: request.action,
        error: errorText(error),
      }),
  );
  return true;
}

/** Builds the route deps once for the Core transport (keeps its route table compact). */
export function coreCarryoverDeps(input: {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  waiting?: CarryoverWaiting;
  allowedProfiles?: readonly string[];
}): CoreCarryoverDeps {
  return {
    browser: input.browser,
    directory: input.directory,
    hostName: input.hostName,
    ...(input.waiting ? { waiting: input.waiting } : {}),
    ...(input.allowedProfiles ? { allowedProfiles: input.allowedProfiles } : {}),
  };
}

export function clearPreparedCarryoverSessions(directory?: string): void {
  if (!directory) {
    preparedSessions.clear();
    return;
  }
  for (const key of [...preparedSessions.keys()])
    if (key.startsWith(`${directory}\u0000`)) preparedSessions.delete(key);
}
