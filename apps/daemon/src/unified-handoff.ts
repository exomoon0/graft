// Unified auth hand-off orchestration: one browser.handoff({kind:"auth", site, account}) call
// produces one single-use link. Opening it shows one card whose active-session choice is the
// real human approval for existing Ed25519-signed single-use carryover (J29/J30), and whose
// manual choice falls back to the existing live viewer. The caller never approves, and every
// secret stays in the daemon.
import { randomUUID } from "node:crypto";
import {
  CarryoverExportResultSchema,
  CarryoverPrepareResultSchema,
  CarryoverReceiptSchema,
  type CarryoverReceipt,
} from "@graft/protocol";
import type { AttentionEntry } from "./attention-queue.js";
import type { BrowserControlService } from "./browser-control-service.js";
import type { PairedSourceDirectory } from "./pairing-service.js";
import {
  assertCarryoverPolicyAllows,
  readDaemonCarryoverPolicy,
  type DaemonCarryoverPolicy,
} from "./carryover-policy.js";
import { CarryoverError } from "./carryover-errors.js";
import {
  approveCarryoverProposal,
  registerCarryoverProposal,
  revokeCarryoverAuthority,
  type CarryoverGrantBinding,
} from "./carryover-grants.js";
import { runCarryover, type CoreCarryoverDeps } from "./core-carryover.js";
import { RemoteViewStore } from "./remote-view-store.js";
import { observeSiteAccount } from "./site-account-observer.js";
import { buildCarryoverScope, parseCarryoverSite } from "./site-carryover-scope.js";
import { createCarryoverRuntime, type CarryoverRuntime } from "./site-carryover-runtime.js";
import {
  profileNameOf,
  resolveDest,
  sourceFor,
  type ResolvedDest,
  type SourceSelection,
} from "./unified-handoff-target.js";
import type {
  UnifiedHandoffActionOutcome,
  UnifiedHandoffBridge,
  UnifiedHandoffCardState,
  UnifiedHandoffChoice,
  UnifiedHandoffPrepared,
  UnifiedHandoffSourceState,
  UnifiedHandoffStartInput,
  UnifiedHandoffStatus,
} from "./unified-handoff-types.js";

interface ObservedSource {
  signedIn?: boolean | "unknown" | undefined;
  account?: string | undefined;
  evidence?: string[] | undefined;
}

export interface UnifiedHandoffDeps {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  runtime?: CarryoverRuntime;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  observeSource?: (input: {
    site: string;
    account: string;
    profile: string;
    tabId?: number;
  }) => Promise<ObservedSource | undefined>;
  /** Paired source Chromes (for example a laptop paired to this host) for the auth card. */
  pairedSources?: PairedSourceDirectory | undefined;
}

interface UnifiedSession {
  requestId: string;
  site: string;
  host: string;
  account: string;
  hostName: string;
  destProfile: string;
  destProfileName?: string;
  destTabId: number;
  destUrl: string;
  sourceProfile?: string | undefined;
  sourceProfileName?: string | undefined;
  sourceTabId?: number | undefined;
  sourceSiteTabId?: number | undefined;
  sourceDeviceId?: string | undefined;
  sourceHost?: string | undefined;
  sourceAvailable: boolean;
  sourceDetail?: string | undefined;
  activeAccount?: string | undefined;
  status: UnifiedHandoffStatus;
  message: string;
  detail?: string | undefined;
  error?: string | undefined;
  fallbackReason?: string | undefined;
  manualUrl?: string | undefined;
  requestPath: string;
  expiresAt: number;
  entry: AttentionEntry;
  resolved: boolean;
  busy: boolean;
  bind?: string | undefined;
  publicUrl?: string | undefined;
  reconnectGraceSeconds?: number | undefined;
}

function accountKey(value: string): string {
  return value.trim().toLowerCase().replace(/^@/, "");
}

function sameAccount(left: string, right: string): boolean {
  return accountKey(left) === accountKey(right);
}

function mismatchMessage(observed: string, wanted: string): string {
  return `Currently active on source Chrome: ${observed}. Switch to ${wanted} in Chrome first, then click Approve.`;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000);
}

function sourceStateOf(
  session: Pick<UnifiedSession, "sourceAvailable" | "sourceDetail" | "account">,
  observed: ObservedSource | undefined,
): UnifiedHandoffSourceState {
  if (!session.sourceAvailable)
    return {
      available: false,
      ...(session.sourceDetail ? { detail: session.sourceDetail } : {}),
    };
  const active = observed?.account?.trim() || undefined;
  if (active && !sameAccount(active, session.account))
    return {
      available: true,
      activeAccount: active,
      mismatch: true,
      message: mismatchMessage(active, session.account),
    };
  return {
    available: true,
    ...(active ? { activeAccount: active } : {}),
  };
}

function cardState(session: UnifiedSession): UnifiedHandoffCardState {
  const observed = session.activeAccount;
  const mismatch = Boolean(observed && !sameAccount(observed, session.account));
  const mismatchText =
    mismatch && observed ? mismatchMessage(observed, session.account) : undefined;
  return {
    id: session.requestId,
    requestId: session.requestId,
    site: session.site,
    account: session.account,
    status: session.status,
    sourceAvailable: session.sourceAvailable,
    ...(observed ? { sourceActiveAccount: observed } : {}),
    mismatch,
    ...(mismatchText ? { mismatchMessage: mismatchText } : {}),
    message: session.message,
    ...(session.detail ? { detail: session.detail } : {}),
    ...(session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}),
    ...(session.manualUrl ? { manualUrl: session.manualUrl } : {}),
    requestPath: session.requestPath,
    ...(session.error ? { error: session.error } : {}),
  };
}

function entryFor(input: {
  requestId: string;
  site: string;
  host: string;
  account: string;
  destProfile: string;
  destProfileName?: string;
  destTabId: number;
  destUrl: string;
  hostName: string;
  origin: string;
  now: number;
  expiresAt: number;
}): AttentionEntry {
  return {
    id: input.requestId,
    state: "waiting",
    message: `Sign in to ${input.site}`,
    kind: "auth",
    since: new Date(input.now).toISOString(),
    tabId: input.destTabId,
    url: input.destUrl,
    clientInstanceId: input.destProfile,
    profile: input.destProfileName ?? input.destProfile,
    host: input.hostName,
    expected: { origin: input.origin, account: input.account },
    expiresAt: new Date(input.expiresAt).toISOString(),
  };
}

type SourceFields = Pick<UnifiedSession, "sourceAvailable"> &
  Partial<
    Pick<
      UnifiedSession,
      | "sourceProfile"
      | "sourceProfileName"
      | "sourceTabId"
      | "sourceSiteTabId"
      | "sourceDeviceId"
      | "sourceHost"
      | "sourceDetail"
    >
  >;

function sourceFields(
  source: SourceSelection,
  sourceName: string | undefined,
  hostName: string,
): SourceFields {
  return {
    ...(source.profile ? { sourceProfile: source.profile } : {}),
    ...(sourceName ? { sourceProfileName: sourceName } : {}),
    ...(source.tabId !== undefined ? { sourceTabId: source.tabId } : {}),
    ...(source.siteTabId !== undefined ? { sourceSiteTabId: source.siteTabId } : {}),
    ...(source.deviceId ? { sourceDeviceId: source.deviceId } : {}),
    ...(source.hostName
      ? { sourceHost: source.hostName }
      : source.profile
        ? { sourceHost: hostName }
        : {}),
    sourceAvailable: source.available,
    ...(source.detail ? { sourceDetail: source.detail } : {}),
  };
}

export class UnifiedHandoffService implements UnifiedHandoffBridge {
  private readonly sessions = new Map<string, UnifiedSession>();
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private runtime: CarryoverRuntime | undefined;

  constructor(private readonly deps: UnifiedHandoffDeps) {
    this.now = deps.now ?? Date.now;
    this.env = deps.env ?? process.env;
    this.runtime = deps.runtime;
  }

  private observeSource(input: {
    site: string;
    account: string;
    profile: string;
    tabId?: number;
  }): Promise<ObservedSource | undefined> {
    if (this.deps.observeSource) return this.deps.observeSource(input);
    return observeSiteAccount(this.deps.browser, this.deps.directory, {
      site: input.site,
      account: input.account,
      profile: input.profile,
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
    }).catch(() => undefined);
  }

  private sourceObservation(session: UnifiedSession): Promise<ObservedSource | undefined> {
    if (!session.sourceAvailable || !session.sourceProfile) return Promise.resolve(undefined);
    if (session.sourceDeviceId && this.deps.pairedSources)
      return this.deps.pairedSources
        .observeSource(session.sourceDeviceId, {
          site: session.host,
          account: session.account,
          profile: session.sourceProfile,
          ...(session.sourceSiteTabId !== undefined ? { tabId: session.sourceSiteTabId } : {}),
        })
        .catch(() => undefined);
    return this.observeSource({
      site: session.host,
      account: session.account,
      profile: session.sourceProfile,
      ...(session.sourceSiteTabId !== undefined ? { tabId: session.sourceSiteTabId } : {}),
    });
  }

  async start(input: UnifiedHandoffStartInput): Promise<UnifiedHandoffPrepared> {
    const parsed = parseCarryoverSite(input.site);
    const account = input.account.trim();
    if (!account) throw new Error("HANDOFF_INPUT: account is required");
    const dest = await resolveDest(
      this.deps.browser,
      this.deps.directory,
      this.deps.hostName,
      input,
      parsed.host,
      parsed.origin,
    );
    let source = sourceFor(this.deps.browser, dest.profile, parsed.host, input.sourceProfile);
    let sourceName = source.profile
      ? await profileNameOf(this.deps.directory, this.deps.hostName, source.profile)
      : undefined;
    if (!source.available && this.deps.pairedSources) {
      const paired = await this.deps.pairedSources
        .resolveSource(parsed.host, input.sourceProfile)
        .catch(() => undefined);
      if (paired) {
        source = {
          profile: paired.profileId,
          ...(paired.profileName ? { profileName: paired.profileName } : {}),
          tabId: paired.tabId,
          ...(paired.siteTabId !== undefined ? { siteTabId: paired.siteTabId } : {}),
          available: true,
          deviceId: paired.deviceId,
          hostName: paired.hostName,
        };
        sourceName = paired.profileName;
      }
    }
    const session = this.createSession(input, parsed, account, dest, source, sourceName);
    const observed = await this.sourceObservation(session);
    if (observed?.account?.trim()) session.activeAccount = observed.account.trim();
    this.sessions.set(session.requestId, session);
    await this.writePreviewRecord(session);
    const state = sourceStateOf(session, observed);
    return {
      site: session.site,
      account: session.account,
      destProfile: session.destProfile,
      ...(session.destProfileName ? { destProfileName: session.destProfileName } : {}),
      destTabId: session.destTabId,
      destUrl: session.destUrl,
      message: session.message,
      source: state,
    };
  }

  private createSession(
    input: UnifiedHandoffStartInput,
    parsed: ReturnType<typeof parseCarryoverSite>,
    account: string,
    dest: ResolvedDest,
    source: SourceSelection,
    sourceName: string | undefined,
  ): UnifiedSession {
    const now = this.now();
    const requestId = input.requestId;
    const entry = entryFor({
      requestId,
      site: parsed.site,
      host: parsed.host,
      account,
      destProfile: dest.profile,
      ...(dest.profileName ? { destProfileName: dest.profileName } : {}),
      destTabId: dest.tabId,
      destUrl: dest.url,
      hostName: this.deps.hostName,
      origin: parsed.origin,
      now,
      expiresAt: input.expiresAt,
    });
    return {
      requestId,
      site: parsed.site,
      host: parsed.host,
      account,
      hostName: this.deps.hostName,
      destProfile: dest.profile,
      ...(dest.profileName ? { destProfileName: dest.profileName } : {}),
      destTabId: dest.tabId,
      destUrl: dest.url,
      ...sourceFields(source, sourceName, this.deps.hostName),
      status: "awaiting",
      message: `Choose how to sign in to ${parsed.site} as ${account}.`,
      requestPath: `/remote-view/requests/${requestId}`,
      expiresAt: input.expiresAt,
      entry,
      resolved: false,
      busy: false,
      ...(input.bind ? { bind: input.bind } : {}),
      ...(input.publicUrl ? { publicUrl: input.publicUrl } : {}),
      ...(input.reconnectGraceSeconds !== undefined
        ? { reconnectGraceSeconds: input.reconnectGraceSeconds }
        : {}),
    };
  }

  private async writePreviewRecord(session: UnifiedSession): Promise<void> {
    try {
      const store = new RemoteViewStore(this.deps.directory, () => this.now());
      const ttl = Math.max(30, Math.ceil((session.expiresAt - this.now()) / 1000));
      await store.create(
        session.entry,
        session.requestId,
        new Date(this.now()),
        ttl,
        new Date(session.expiresAt),
      );
    } catch {
      // Preview records are an extra surface; the unified card does not depend on one.
    }
  }

  private sessionFor(requestId: string): UnifiedSession {
    const session = this.sessions.get(requestId);
    if (!session) throw new Error(`HANDOFF_SESSION_UNKNOWN: no hand-off matches ${requestId}.`);
    return session;
  }

  async state(requestId: string): Promise<UnifiedHandoffCardState> {
    const session = this.sessionFor(requestId);
    if (session.status === "awaiting" && session.sourceAvailable) {
      const observed = await this.sourceObservation(session);
      if (observed?.account?.trim()) session.activeAccount = observed.account.trim();
    }
    return cardState(session);
  }

  async choose(
    requestId: string,
    action: UnifiedHandoffChoice,
  ): Promise<UnifiedHandoffActionOutcome> {
    const session = this.sessionFor(requestId);
    if (session.busy)
      return {
        ok: false,
        state: cardState(session),
        error: "HANDOFF_BUSY: this hand-off is working.",
      };
    session.busy = true;
    try {
      return action === "manual"
        ? await this.chooseManual(session)
        : await this.chooseActive(session);
    } finally {
      session.busy = false;
    }
  }

  private async chooseManual(session: UnifiedSession): Promise<UnifiedHandoffActionOutcome> {
    if (session.manualUrl) {
      session.status = "manual";
      return { ok: true, state: cardState(session), redirect: session.manualUrl };
    }
    const remaining = Math.max(5, Math.ceil((session.expiresAt - this.now()) / 1000));
    try {
      const handle = await this.deps.browser.tabHandoffs().start({
        tabId: session.destTabId,
        browser: session.destProfile,
        ttlSeconds: remaining,
        request: {
          id: session.requestId,
          kind: "auth",
          expectedAccount: session.account,
        },
        ...(session.bind ? { bind: session.bind } : {}),
        ...(session.publicUrl ? { publicUrl: session.publicUrl } : {}),
        ...(session.reconnectGraceSeconds !== undefined
          ? { reconnectGraceSeconds: session.reconnectGraceSeconds }
          : {}),
      });
      session.status = "manual";
      session.manualUrl = handle.url;
      session.message = "Continue signing in in the live hand-off view.";
      return { ok: true, state: cardState(session), redirect: handle.url };
    } catch (error) {
      session.error = errorText(error);
      return { ok: false, state: cardState(session), error: session.error };
    }
  }

  private async sourcePrecheck(session: UnifiedSession): Promise<string | undefined> {
    if (!session.sourceAvailable || !session.sourceProfile || session.sourceTabId === undefined)
      return `HANDOFF_SOURCE_UNAVAILABLE: ${
        session.sourceDetail ?? "no paired source browser is available"
      }. Sign in manually instead.`;
    const observed = await this.sourceObservation(session);
    const active = observed?.account?.trim() || undefined;
    if (active) session.activeAccount = active;
    return active && !sameAccount(active, session.account)
      ? mismatchMessage(active, session.account)
      : undefined;
  }

  private async chooseActive(session: UnifiedSession): Promise<UnifiedHandoffActionOutcome> {
    const blocked = await this.sourcePrecheck(session);
    if (blocked) {
      session.error = blocked;
      return { ok: false, state: cardState(session), error: blocked };
    }
    try {
      return await this.runActiveCarryover(session);
    } catch (error) {
      session.status =
        error instanceof CarryoverError && error.code === "CARRYOVER_SOURCE_ACCOUNT_MISMATCH"
          ? "awaiting"
          : "error";
      session.error = errorText(error);
      session.message = "Carryover could not complete.";
      return { ok: false, state: cardState(session), error: session.error };
    }
  }

  private async runActiveCarryover(session: UnifiedSession): Promise<UnifiedHandoffActionOutcome> {
    const policy = await readDaemonCarryoverPolicy(this.deps.directory, this.env);
    const scope = buildCarryoverScope({
      site: session.site,
      account: session.account,
      excludedSites: policy.excludedSites,
    });
    this.assertPolicy(policy, scope, session);
    const grant = this.humanGrant(session, scope);
    session.status = "working";
    session.message = "Carrying over your active session...";
    session.error = undefined;
    const deps = this.carryoverDeps();
    const prepared = CarryoverPrepareResultSchema.parse(
      await runCarryover(
        {
          kind: "core.carryover",
          requestId: randomUUID(),
          action: "prepare",
          approvalId: session.requestId,
          sourceHost: session.sourceHost ?? session.hostName,
          sourceProfile: session.sourceProfile ?? "",
          host: session.hostName,
          site: scope.site,
          account: session.account,
          targetProfile: session.destProfile,
          grant,
        },
        deps,
      ),
    );
    const exportRequest = {
      approvalId: session.requestId,
      sourceHost: session.sourceHost ?? session.hostName,
      sourceProfile: session.sourceProfile ?? "",
      host: session.hostName,
      site: scope.site,
      account: session.account,
      publicKey: prepared.publicKey,
      binding: prepared.binding,
      grant,
      ...(session.sourceTabId !== undefined ? { tabId: session.sourceTabId } : {}),
    };
    const exported =
      session.sourceDeviceId && this.deps.pairedSources
        ? CarryoverExportResultSchema.parse(
            await this.deps.pairedSources.exportSource(session.sourceDeviceId, exportRequest),
          )
        : CarryoverExportResultSchema.parse(
            await runCarryover(
              {
                kind: "core.carryover",
                requestId: randomUUID(),
                action: "export",
                ...exportRequest,
              },
              deps,
            ),
          );
    const receipt = CarryoverReceiptSchema.parse(
      await runCarryover(
        {
          kind: "core.carryover",
          requestId: randomUUID(),
          action: "import",
          approvalId: session.requestId,
          sourceHost: session.sourceHost ?? session.hostName,
          host: session.hostName,
          sessionId: prepared.sessionId,
          envelope: exported.envelope,
          publicKey: exported.publicKey,
          binding: prepared.binding,
          grant,
          tabId: session.destTabId,
        },
        deps,
      ),
    );
    return this.applyReceipt(session, receipt);
  }

  private assertPolicy(
    policy: DaemonCarryoverPolicy,
    scope: ReturnType<typeof buildCarryoverScope>,
    session: UnifiedSession,
  ): void {
    assertCarryoverPolicyAllows({
      policy,
      scope,
      host: session.hostName,
      profile: session.sourceProfile ?? "",
    });
    assertCarryoverPolicyAllows({
      policy,
      scope,
      host: session.hostName,
      profile: session.destProfile,
    });
  }

  private humanGrant(
    session: UnifiedSession,
    scope: ReturnType<typeof buildCarryoverScope>,
  ): string {
    const binding: CarryoverGrantBinding = {
      sourceHost: session.sourceHost ?? session.hostName,
      sourceProfile: session.sourceProfile ?? "",
      destHost: session.hostName,
      destProfile: session.destProfile,
      origins: [...scope.origins],
      site: scope.site,
      account: session.account,
      requestId: session.requestId,
    };
    const now = this.now();
    registerCarryoverProposal(this.deps.directory, binding, now);
    return approveCarryoverProposal(this.deps.directory, session.requestId, now).token;
  }

  private applyReceipt(
    session: UnifiedSession,
    receipt: CarryoverReceipt,
  ): UnifiedHandoffActionOutcome {
    if (receipt.outcome === "verified-signed-in") {
      session.status = "verified";
      session.message = `Signed in as ${receipt.verifiedAccount ?? session.account}.`;
      session.detail = `${receipt.summary.cookies} cookies and ${receipt.summary.localStorageEntries + receipt.summary.sessionStorageEntries} storage entries carried over.`;
      session.error = undefined;
      return { ok: true, state: cardState(session) };
    }
    session.status = "fallback";
    session.fallbackReason = receipt.fallback?.reason;
    session.manualUrl = receipt.fallback?.url;
    session.message = `Carryover was not verified (${receipt.fallback?.reason ?? "unverified"}).`;
    session.detail = receipt.detail;
    return {
      ok: true,
      state: cardState(session),
      ...(receipt.fallback?.url ? { redirect: receipt.fallback.url } : {}),
    };
  }

  private carryoverDeps(): CoreCarryoverDeps {
    const runtime =
      this.runtime ??
      (this.runtime = createCarryoverRuntime(this.deps.browser, this.deps.directory));
    return {
      browser: this.deps.browser,
      directory: this.deps.directory,
      hostName: this.deps.hostName,
      runtime,
      env: this.env,
      now: this.now,
      waiting: this.carryoverWaiting(),
      observeSource: (input) => this.observeSource(input),
    };
  }

  /** The waiting adapter core carryover uses for unified sessions (plus any base queue). */
  carryoverWaiting(base?: {
    sync(): void;
    queue: { get(id: string): AttentionEntry | undefined };
    resolve(id: string, answer?: "done" | "cancelled"): boolean;
  }): {
    sync(): void;
    queue: { get(id: string): AttentionEntry | undefined };
    resolve(id: string, answer?: "done" | "cancelled"): boolean;
  } {
    return {
      sync: () => base?.sync(),
      queue: {
        get: (id) => {
          const session = this.sessions.get(id);
          if (session && !session.resolved && session.status !== "cancelled") return session.entry;
          return base?.queue.get(id);
        },
      },
      resolve: (id, answer = "done") => {
        const session = this.sessions.get(id);
        if (session) {
          session.resolved = true;
          if (answer === "cancelled") session.status = "cancelled";
          return true;
        }
        return base?.resolve(id, answer) ?? false;
      },
    };
  }

  stop(requestId: string): void {
    const session = this.sessions.get(requestId);
    if (!session) return;
    session.status = "cancelled";
    session.message = "This hand-off was cancelled.";
    revokeCarryoverAuthoritySafe(this.deps.directory, requestId);
  }
}

function revokeCarryoverAuthoritySafe(directory: string, requestId: string): void {
  try {
    revokeCarryoverAuthority(directory, requestId);
  } catch {
    // Nothing to revoke when no authority was ever issued.
  }
}
