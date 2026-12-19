// Remote-view session hub: authenticated sessions, one writer per tab, fenced input, adaptive
// screencast, and a durable human lease. Takeover pauses only the affected tab; disconnect, idle
// lock, revocation and restart keep it held until handback rechecks target/profile/state. No secrets logged.
import { randomUUID } from "node:crypto";
import { targetIdentity } from "./browser-control-values.js";
import { cssViewportByMetrics, frameGeometry } from "./tab-handoff-input.js";
import type { ResolvedHandoffTab } from "./tab-handoff.js";
import type { RemoteViewConfig } from "./remote-view-config.js";
import {
  RemoteViewBearerAuth,
  RemoteViewSessionTokens,
  hasRemoteViewScope,
  redactSecrets,
  type RemoteViewPrincipal,
  type RemoteViewSessionPayload,
} from "./remote-view-auth.js";
import type { RemoteViewFence } from "./remote-view-input.js";
import {
  dispatchControlFor,
  dispatchInputFor,
  parseViewerActionFor,
} from "./remote-view-dispatch.js";
import type { RemoteViewRecord } from "./remote-view-store.js";
import {
  assertTokenProfileAllowed,
  profileAllowed,
  requestPrincipalFor,
} from "./remote-view-profile.js";
import { createHubScreencast, type RemoteViewScreencast } from "./remote-view-screencast.js";
import {
  handoffLeaseBook,
  mayAdoptLease,
  notifyAuthHandback,
  leaseKeys,
  observeWithReconciliation,
  type HandoffLeaseBook,
  recheckLeaseTarget,
  releaseRequestLease,
  updateLeaseState,
  type RemoteViewLease,
} from "./remote-view-lease.js";
import {
  RemoteViewError,
  type RemoteViewCreated,
  type RemoteViewHubDeps,
  type RemoteViewSessionSummary,
  type RemoteViewStateMessage,
  type RemoteViewTab,
  type RemoteViewViewerSocket,
  type Session,
  type StateOverride,
} from "./remote-view-types.js";
import type { RemoteViewNavigationHost } from "./remote-view-navigation.js";
import {
  currentViewerSession,
  drainingError,
  expectationFields,
  leaseFromSession,
  positiveNumber,
  sameViewport,
  selectTab,
  sessionStateMessage,
  sessionSummary,
  tabAllowed as tabAllowedFor,
  tabsForPrincipal as tabsForPrincipalOf,
  tabsForSession as tabsForSessionOf,
} from "./remote-view-state.js";

export class RemoteViewHub {
  readonly bearerAuth: RemoteViewBearerAuth;
  readonly tokens: RemoteViewSessionTokens;
  readonly epoch = randomUUID();
  private readonly config: RemoteViewConfig;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly leases: Map<string, RemoteViewLease>;
  private readonly leaseBook: HandoffLeaseBook;
  private readonly revokedJtis = new Set<string>();
  private readonly unsubscribe: () => void;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: RemoteViewHubDeps) {
    this.config = deps.config;
    this.now = deps.now ?? (() => Date.now());
    this.bearerAuth = new RemoteViewBearerAuth(deps.config.bearerTokens);
    this.tokens = new RemoteViewSessionTokens(deps.config.signingKey, this.now);
    this.leaseBook = handoffLeaseBook(deps.gate, deps.leaseStore);
    this.leases = this.leaseBook.leases;
    this.unsubscribe = deps.cdp.onEvent((clientId, tabId, method, params, sessionId) =>
      this.onCdpEvent(clientId, tabId, method, params, sessionId),
    );
  }

  authenticateBearer(token: string | undefined): RemoteViewPrincipal | undefined {
    return this.bearerAuth.authenticate(token);
  }

  verifySessionToken(
    token: string,
  ): { session: RemoteViewSessionSummary; payload: RemoteViewSessionPayload } | undefined {
    const payload = this.tokens.verify(token, this.now());
    if (!payload || this.revokedJtis.has(payload.jti)) return undefined;
    const session = this.sessions.get(payload.sid);
    if (!session || session.locked || session.tokenJti !== payload.jti) return undefined;
    const now = this.now();
    if (now >= session.expiresAt || now >= payload.exp) {
      this.lockSession(session.id, "expired");
      return undefined;
    }
    if (now - session.lastActivityAt > this.config.idleTimeoutMs) {
      this.lockSession(session.id, "idle");
      return undefined;
    }
    return { session: sessionSummary(session), payload };
  }

  async createSession(input: {
    principal: RemoteViewPrincipal;
    tabId?: number;
    browser?: string;
    expectations?: import("./remote-view-types.js").RemoteViewExpectations;
  }): Promise<RemoteViewCreated> {
    const principal = input.principal;
    this.sweep();
    this.assertCreateAllowed(principal);
    const context = await this.resolveNewSession(principal, input);
    const scopes = [...principal.scopes];
    const sessionId = randomUUID().slice(0, 12);
    const issued = this.tokens.issue({
      sessionId,
      subject: principal.subject,
      scopes,
      ...(principal.tabs ? { tabs: principal.tabs } : {}),
      ...(principal.profiles ? { profiles: principal.profiles } : {}),
      ttlMs: this.config.sessionTtlMs,
    });
    const holder: { session?: Session } = {};
    const screencast = this.createScreencast(holder);
    const createdAt = this.now();
    const session: Session = {
      id: sessionId,
      subject: principal.subject,
      scopes: new Set(scopes),
      ...(principal.tabs ? { allowedTabs: [...principal.tabs] } : {}),
      ...(principal.profiles ? { allowedProfiles: [...principal.profiles] } : {}),
      tokenJti: issued.payload.jti,
      browserClientId: context.resolved.target.clientInstanceId,
      target: context.resolved.target,
      chatId: context.resolved.chatId,
      title: context.resolved.title ?? context.selected.title,
      url: context.selected.url,
      ...expectationFields(input.expectations),
      mode: context.lease ? "user" : "agent",
      pausedBySession: Boolean(context.lease),
      viewer: null,
      viewport: { width: 1280, height: 720 },
      screencast,
      casting: false,
      switching: false,
      draining: false,
      locked: false,
      targetGen: 1,
      viewportGen: 1,
      frameSeq: 0,
      lastSeq: 0,
      pump: undefined,
      createdAt,
      lastActivityAt: createdAt,
      expiresAt: issued.payload.exp,
    };
    holder.session = session;
    if (!this.leaseBook.reserveViewer(context.key, "remote-view:" + session.id))
      throw new RemoteViewError(409, "tab already has a remote viewer");
    if (context.lease) {
      const lease = { ...context.lease, sessionId: session.id };
      this.leases.set(context.key, lease);
      if (!this.leaseBook.save()) {
        this.leases.set(context.key, context.lease);
        this.leaseBook.releaseViewer(context.key, "remote-view:" + session.id);
        throw new RemoteViewError(503, "could not persist the reconnect; the tab is still held");
      }
    }
    this.sessions.set(session.id, session);
    this.ensureSweeper();
    this.safeLog(`remote-view: session opened tab=${session.target.tabId}`);
    return {
      sessionId: session.id,
      token: issued.token,
      expiresAt: issued.payload.exp,
      idleTimeoutMs: this.config.idleTimeoutMs,
      tabId: session.target.tabId,
      tabs: this.tabsForSession(session),
      mode: session.mode,
      epoch: this.epoch,
      targetGen: session.targetGen,
      viewportGen: session.viewportGen,
      leaseHeld: Boolean(context.lease),
    };
  }

  /** Open the exact tab and profile bound to the typed request. */
  async openRequestSession(
    record: Pick<
      RemoteViewRecord,
      | "requestId"
      | "tabId"
      | "profile"
      | "profileName"
      | "host"
      | "kind"
      | "expectedUrl"
      | "expectedOrigin"
      | "expectedAccount"
      | "confirmation"
      | "actionLabel"
      | "expiresAt"
    >,
  ): Promise<RemoteViewCreated> {
    const principal = await requestPrincipalFor(this.deps, this.config, record);
    return this.createSession({
      principal,
      tabId: record.tabId,
      browser: record.profile,
      expectations: {
        requestId: record.requestId,
        kind: record.kind,
        ...(record.expectedUrl ? { expectedUrl: record.expectedUrl } : {}),
        ...(record.expectedOrigin ? { expectedOrigin: record.expectedOrigin } : {}),
        ...(record.expectedAccount ? { expectedAccount: record.expectedAccount } : {}),
        ...(record.confirmation ? { confirmation: record.confirmation } : {}),
        ...(record.actionLabel ? { actionLabel: record.actionLabel } : {}),
      },
    });
  }

  async releaseLeaseForRequest(
    requestId: string,
    options?: { reconciled?: "human-confirmed" },
  ): Promise<{ released: boolean; detail?: string }> {
    const lease = [...this.leases.values()].find(
      (item) => item.surface !== "relay" && item.requestId === requestId,
    );
    if (!lease) return { released: false, detail: "no human lease is held for this request" };
    const session = [...this.sessions.values()].find((item) => item.id === lease.sessionId);
    if (session) {
      await this.handback(session, options?.reconciled);
      if (this.leases.has(lease.targetKey))
        return { released: false, detail: "handback recheck failed" };
      return { released: true };
    }
    const result = await releaseRequestLease({
      lease,
      deps: this.deps,
      book: this.leaseBook,
      ...(options?.reconciled ? { reconciled: options.reconciled } : {}),
    });
    return result;
  }
  private assertCreateAllowed(principal: RemoteViewPrincipal): void {
    if (principal.kind !== "bearer" || !hasRemoteViewScope(principal, "view"))
      throw new RemoteViewError(403, "view scope required");
    if (this.sessions.size >= this.config.maxSessions)
      throw new RemoteViewError(429, "too many remote-view sessions");
  }

  private async resolveNewSession(
    principal: RemoteViewPrincipal,
    input: { tabId?: number; browser?: string; expectations?: { requestId?: string } },
  ): Promise<{
    selected: RemoteViewTab;
    resolved: ResolvedHandoffTab;
    key: string;
    lease: RemoteViewLease | undefined;
  }> {
    const allTabs = this.deps.listTabs(input.browser);
    const tabs = this.tabsForPrincipal(principal, input.browser);
    const selected = this.selectTab(tabs, input.tabId);
    assertTokenProfileAllowed(principal, input, allTabs, tabs, selected);
    if (!selected) throw new RemoteViewError(404, "no drivable tab available");
    const resolved = await this.resolveSelected(selected, input.browser);
    if (principal.profiles && !profileAllowed(principal.profiles, resolved.target.clientInstanceId))
      throw new RemoteViewError(403, "profile is not allowed for this token");
    const key = targetIdentity(resolved.target);
    if ([...this.sessions.values()].some((session) => targetIdentity(session.target) === key))
      throw new RemoteViewError(409, "tab already has a remote-view session");
    const lease = this.leases.get(key);
    if (this.deps.gate.isPaused(key) && !lease)
      throw new RemoteViewError(409, "tab is busy with a hand-off or another takeover");
    if (lease && !mayAdoptLease(lease, principal, input.expectations?.requestId))
      throw new RemoteViewError(409, "tab has a different human lease");
    return { selected, resolved, key, lease };
  }

  private async resolveSelected(
    selected: RemoteViewTab,
    browser: string | undefined,
  ): Promise<ResolvedHandoffTab> {
    try {
      return await this.deps.resolveTarget(selected.tabId, selected.browser ?? browser);
    } catch {
      throw new RemoteViewError(404, "tab unavailable");
    }
  }

  private createScreencast(holder: { session?: Session }): RemoteViewScreencast {
    return createHubScreencast({
      config: this.config,
      now: this.now,
      epoch: () => this.epoch,
      session: () => holder.session,
      connected: (target) => this.deps.cdp.connected(target),
      fire: (target, method, params) => this.deps.cdp.fire(target, method, params),
    });
  }
  stateForSession(sessionId: string): RemoteViewStateMessage | undefined {
    const session = this.sessions.get(sessionId);
    return session ? this.stateMessage(session) : undefined;
  }

  listSessions(): RemoteViewSessionSummary[] {
    return [...this.sessions.values()].map((session) => sessionSummary(session));
  }

  listTabsForPrincipal(principal: RemoteViewPrincipal, browser?: string): RemoteViewTab[] {
    return tabsForPrincipalOf(this.deps, principal, browser);
  }

  listLeases(): RemoteViewLease[] {
    return [...this.leases.values()];
  }

  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.lastActivityAt = this.now();
  }

  hasOpenViewer(sessionId: string): boolean {
    const viewer = this.sessions.get(sessionId)?.viewer;
    return Boolean(viewer?.isOpen());
  }

  async attachViewer(
    sessionId: string,
    token: string,
    viewer: RemoteViewViewerSocket,
  ): Promise<void> {
    const verified = this.verifySessionToken(token);
    const session = this.sessions.get(sessionId);
    if (!verified || !session || verified.payload.sid !== sessionId)
      throw new RemoteViewError(401, "unauthorized");
    if (session.viewer && session.viewer !== viewer && session.viewer.isOpen())
      throw new RemoteViewError(409, "session already connected");
    session.viewer = viewer;
    this.touch(session.id);
    const key = targetIdentity(session.target);
    this.deps.cdp.bind(session.target);
    if (session.mode === "user") this.deps.gate.viewerConnected(key);
    try {
      await this.startCast(session);
    } catch {
      this.sendError(session, "remote view unavailable");
      this.lockSession(session.id, "error");
      throw new RemoteViewError(503, "remote view unavailable");
    }
    this.sendState(session);
  }

  viewerDisconnected(sessionId: string, viewer: RemoteViewViewerSocket): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.viewer !== viewer) return;
    session.viewer = null;
    session.targetGen += 1;
    session.lastSeq = 0;
    this.stopCast(session);
    this.deps.cdp.release(session.target);
    for (const key of leaseKeys(this.leases, session)) this.deps.gate.viewerDisconnected(key);
  }

  handleViewerMessage(sessionId: string, raw: string, viewer?: RemoteViewViewerSocket): void {
    const session = currentViewerSession(this.sessions.get(sessionId), viewer);
    if (!session) return;
    if (raw.length > this.config.maxMessageBytes)
      return this.sendError(session, "message too large");
    this.touch(session.id);
    const action = parseViewerActionFor(session, raw, (message) =>
      this.sendError(session, message),
    );
    if (!action) return;
    if (action.kind === "ping") {
      if (action.fence.seq !== undefined && !this.acceptFence(session, action.fence, true)) return;
      return this.sendState(session);
    }
    if (!this.acceptFence(session, action.fence, false)) return;
    if (session.draining) return this.sendError(session, drainingError(action));
    if (action.kind === "input")
      return dispatchInputFor(session, action.commands, this.deps.cdp, (message) =>
        this.sendError(session, message),
      );
    if (!hasRemoteViewScope(session, "control")) return this.sendError(session, "control required");
    dispatchControlFor(session, action, {
      takeover: () => void this.takeover(session),
      handback: () => void this.handback(session),
      navHost: () => this.navHost(),
      sendError: (message) => this.sendError(session, message),
    });
  }

  sweep(now = this.now()): string[] {
    const locked: string[] = [];
    for (const session of [...this.sessions.values()]) {
      if (now >= session.expiresAt) {
        this.lockSession(session.id, "expired");
        locked.push(session.id);
      } else if (now - session.lastActivityAt > this.config.idleTimeoutMs) {
        this.lockSession(session.id, "idle");
        locked.push(session.id);
      }
    }
    return locked;
  }

  lockSession(
    sessionId: string,
    reason: "idle" | "expired" | "revoked" | "disconnect" | "closed" | "error",
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.locked) return false;
    session.locked = true;
    this.revokedJtis.add(session.tokenJti);
    this.sessions.delete(sessionId);
    this.leaseBook.releaseViewer(targetIdentity(session.target), "remote-view:" + sessionId);
    if (session.viewer) this.send(session, { type: "state", state: "locked", reason });
    const viewer = session.viewer;
    session.viewer = null;
    if (viewer?.isOpen()) viewer.close(4001, "locked");
    this.stopCast(session);
    this.deps.cdp.release(session.target);
    for (const key of leaseKeys(this.leases, session)) this.deps.gate.viewerDisconnected(key);
    if (!this.sessions.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
    this.safeLog(`remote-view: session locked reason=${reason} tab=${session.target.tabId}`);
    return true;
  }

  revokeSession(sessionId: string): boolean {
    return this.lockSession(sessionId, "revoked");
  }

  browserDisconnected(clientInstanceId: string): void {
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId) continue;
      session.casting = false;
      this.clearPump(session);
      for (const key of leaseKeys(this.leases, session)) this.deps.gate.browserDisconnected(key);
      this.sendState(session, "browser-disconnected");
    }
  }

  browserReconnected(clientInstanceId: string): void {
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId || session.locked) continue;
      const attached = Boolean(session.viewer?.isOpen());
      for (const key of leaseKeys(this.leases, session))
        this.deps.gate.browserReconnected(key, attached);
      if (!attached) continue;
      this.deps.cdp.bind(session.target);
      void this.startCast(session).then(
        () => this.sendState(session),
        () => this.sendState(session, "browser-disconnected"),
      );
    }
  }

  close(): void {
    for (const session of [...this.sessions.values()]) this.lockSession(session.id, "closed");
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    this.unsubscribe();
  }

  private acceptFence(session: Session, fence: RemoteViewFence, ping: boolean): boolean {
    if (ping && fence.seq === undefined && fence.epoch === undefined) return true;
    if (
      fence.seq === undefined ||
      fence.epoch === undefined ||
      fence.targetGen === undefined ||
      fence.viewportGen === undefined
    ) {
      this.sendError(session, "fencing required");
      return false;
    }
    if (fence.epoch !== this.epoch) {
      this.sendError(session, "stale epoch");
      return false;
    }
    if (fence.targetGen !== session.targetGen) {
      this.sendError(session, "stale target");
      return false;
    }
    if (fence.viewportGen !== session.viewportGen) {
      this.sendError(session, "stale viewport");
      return false;
    }
    if (fence.seq <= session.lastSeq) {
      this.sendError(session, "stale input");
      return false;
    }
    session.lastSeq = fence.seq;
    return true;
  }

  private async drainAgent(key: string): Promise<void> {
    const hook = this.deps.drain;
    if (!hook) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        hook(key, this.config.drainMs),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, this.config.drainMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async takeover(session: Session): Promise<void> {
    if (session.mode === "user" && session.pausedBySession) return this.sendState(session);
    if (session.draining) return this.sendError(session, "tab is busy");
    const key = targetIdentity(session.target);
    if (this.leases.has(key)) return this.sendError(session, "tab is busy");
    if (!this.deps.gate.begin(key)) return this.sendError(session, "tab is busy");
    const pausedKeys = [key];
    if (session.locked) {
      for (const paused of pausedKeys) this.deps.gate.resume(paused);
      return;
    }
    session.mode = "user";
    session.pausedBySession = true;
    session.draining = true;
    if (!this.leaseBook.acquire(leaseFromSession(session, key, this.deps.hostName, this.now()))) {
      session.mode = "agent";
      session.pausedBySession = false;
      session.draining = false;
      this.deps.gate.resume(key);
      return this.sendError(session, "could not persist the lease");
    }
    this.safeLog(`remote-view: human lease acquired tab=${session.target.tabId}`);
    await this.drainTakeover(key);
    if (session.locked || session.mode !== "user") return;
    session.draining = false;
    session.targetGen += 1;
    this.deps.gate.viewerConnected(key);
    this.sendState(session);
  }

  private async drainTakeover(key: string): Promise<void> {
    try {
      if (this.deps.drain) await this.drainAgent(key);
      else if (this.config.drainMs > 0)
        await new Promise<void>((resolve) => setTimeout(resolve, this.config.drainMs));
    } catch {
      // The gate is already paused; a drain hook failure still leaves the human in control.
    }
  }

  private async handback(session: Session, reconciled?: "human-confirmed"): Promise<void> {
    const key = targetIdentity(session.target);
    const lease = this.leases.get(key);
    if (!lease && !session.pausedBySession) {
      session.mode = "agent";
      return this.sendState(session);
    }
    if (!lease) {
      session.pausedBySession = false;
      session.mode = "agent";
      return this.sendState(session);
    }
    if (session.draining || session.switching) return this.sendError(session, "tab is busy");
    session.draining = true; // Freeze human input while verifying the pinned document.
    let recheck: boolean;
    try {
      recheck = await recheckLeaseTarget(
        session,
        lease,
        observeWithReconciliation(this.deps, reconciled),
      );
    } catch {
      recheck = false;
    } finally {
      session.draining = false;
    }
    if (session.locked) return;
    if (!recheck || !this.leaseBook.release(lease)) {
      this.sendError(session, "handback recheck failed");
      return;
    }
    notifyAuthHandback(this.deps, lease);
    session.pausedBySession = false;
    session.mode = "agent";
    session.targetGen += 1;
    this.safeLog(`remote-view: human lease released tab=${session.target.tabId}`);
    this.sendState(session);
  }

  private navHost(): RemoteViewNavigationHost {
    return {
      cdp: this.deps.cdp,
      gate: this.deps.gate,
      resolveTarget: (tabId, browser) => this.deps.resolveTarget(tabId, browser),
      listTabs: (browser) => this.deps.listTabs(browser),
      now: () => this.now(),
      lease: (key) => this.leases.get(key),
      setLease: (key, lease) => void this.leases.set(key, lease),
      deleteLease: (key) => void this.leases.delete(key),
      persistLeases: () => this.leaseBook.save(),
      stopCast: (session) => this.stopCast(session),
      startCast: (session) => this.startCast(session),
      sendState: (session) => this.sendState(session),
      sendError: (session, message) => this.sendError(session, message),
      tabAllowed: (session, tabId) => this.tabAllowed(session, tabId),
      reserveViewer: (key, id) => this.leaseBook.reserveViewer(key, "remote-view:" + id),
      releaseViewer: (key, id) => this.leaseBook.releaseViewer(key, "remote-view:" + id),
      updateLeaseState: (session) => updateLeaseState(this.leaseBook.store, this.leases, session),
    };
  }

  private async startCast(session: Session): Promise<void> {
    await this.deps.cdp.command(session.target, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
    const cssViewport = await cssViewportByMetrics((method, params) =>
      this.deps.cdp.command(session.target, method, params),
    );
    if (cssViewport) session.cssViewport = cssViewport;
    await this.deps.cdp.command(
      session.target,
      "Page.startScreencast",
      session.screencast.startParams(),
    );
    session.casting = true;
    this.ensurePump(session);
  }

  private stopCast(session: Session): void {
    this.clearPump(session);
    session.screencast.clearPending();
    if (!session.casting) return;
    session.casting = false;
    this.deps.cdp.fire(session.target, "Page.stopScreencast", {});
    this.deps.cdp.fire(session.target, "Emulation.setFocusEmulationEnabled", { enabled: false });
  }

  private ensurePump(session: Session): void {
    if (session.pump) return;
    session.pump = setInterval(() => {
      if (!session.casting || session.locked || !session.viewer?.isOpen()) return;
      session.screencast.flush({
        bufferedAmount: () => session.viewer?.bufferedAmount() ?? 0,
        send: (message) => this.send(session, message),
      });
    }, 50);
    session.pump.unref?.();
  }

  private clearPump(session: Session): void {
    if (!session.pump) return;
    clearInterval(session.pump);
    session.pump = undefined;
  }

  private onCdpEvent(
    clientInstanceId: string,
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    if (method !== "Page.screencastFrame") return;
    for (const session of this.sessions.values()) {
      if (session.target.clientInstanceId !== clientInstanceId) continue;
      if (session.target.tabId !== tabId) {
        // Another tab in the profile (for example an OAuth popup) is never auto-followed;
        // refresh the explicit tab list instead.
        if (session.viewer?.isOpen()) this.sendState(session);
        continue;
      }
      this.forwardFrame(session, params, sessionId);
    }
  }

  private forwardFrame(
    session: Session,
    params: Record<string, unknown>,
    sessionId: unknown,
  ): void {
    if (!session.casting || !session.viewer?.isOpen()) {
      this.ackFrame(session, params.sessionId ?? sessionId);
      return;
    }
    this.updateViewport(session, params.metadata);
    const viewer = session.viewer;
    const result = session.screencast.handleFrame(params, sessionId, {
      bufferedAmount: () => viewer.bufferedAmount(),
      send: (message) => this.send(session, message),
    });
    this.ackFrame(session, result.ackSessionId);
  }

  private ackFrame(session: Session, ack: unknown): void {
    if (ack === undefined || ack === null) return;
    this.deps.cdp.fire(session.target, "Page.screencastFrameAck", { sessionId: ack });
  }

  private updateViewport(session: Session, metadata: unknown): void {
    const record =
      metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
    const geometry = frameGeometry(
      positiveNumber(record.deviceWidth),
      positiveNumber(record.deviceHeight),
      record.deviceScaleFactor,
      session.cssViewport,
    );
    if (!geometry) return;
    if (sameViewport(session.viewport, geometry)) {
      session.viewport = geometry;
      return;
    }
    session.viewport = geometry;
    session.viewportGen += 1;
    session.screencast.clearPending();
    this.sendState(session);
  }

  private send(session: Session, message: object): boolean {
    const viewer = session.viewer;
    return viewer?.isOpen() ? viewer.send(JSON.stringify(message)) : false;
  }

  private sendError(session: Session, message: string): void {
    this.send(session, { type: "error", message });
    this.flushFrame(session);
  }

  private sendState(session: Session, override?: StateOverride): void {
    this.send(session, this.stateMessage(session, override));
    this.flushFrame(session);
  }

  private flushFrame(session: Session): void {
    if (!session.casting || !session.viewer?.isOpen()) return;
    session.screencast.flush({
      bufferedAmount: () => session.viewer?.bufferedAmount() ?? 0,
      send: (message) => this.send(session, message),
    });
  }

  private stateMessage(session: Session, override?: StateOverride): RemoteViewStateMessage {
    return sessionStateMessage(session, {
      epoch: this.epoch,
      idleTimeoutMs: this.config.idleTimeoutMs,
      tabs: this.tabsForSession(session),
      ...(override ? { override } : {}),
    });
  }

  private tabsForPrincipal(principal: RemoteViewPrincipal, browser?: string): RemoteViewTab[] {
    return tabsForPrincipalOf(this.deps, principal, browser);
  }

  private tabsForSession(session: Session): RemoteViewTab[] {
    return tabsForSessionOf(this.deps, session);
  }

  private tabAllowed(session: Session, tabId: number): boolean {
    return tabAllowedFor(this.deps, session, tabId);
  }

  private selectTab(
    tabs: RemoteViewTab[],
    requested: number | undefined,
  ): RemoteViewTab | undefined {
    return selectTab(tabs, requested);
  }

  private ensureSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), this.config.idleSweepMs);
    this.sweeper.unref?.();
  }

  private safeLog(line: string): void {
    if (!this.deps.log) return;
    this.deps.log(redactSecrets(line, this.bearerAuth.secretValues));
  }
}
