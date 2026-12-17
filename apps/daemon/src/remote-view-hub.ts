// Remote-view session hub: owns authenticated interactive sessions, one writer per tab,
// relays fenced input to the bound browser target through the existing CDP channel, streams
// frames through the adaptive screencast controller, and manages a durable exclusive human
// lease. Taking over pauses agent dispatch for the tab and the rest of its browser profile,
// drains in-flight work, and persists the lease; disconnects, idle locks, revocation, and
// daemon restarts keep it held until an explicit handback rechecks the target. No secrets logged.
import { randomUUID } from "node:crypto";
import { targetIdentity } from "./browser-control-values.js";
import { cssViewportByMetrics, frameGeometry, type HandoffViewport } from "./tab-handoff-input.js";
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
import { parseRemoteViewMessage, type RemoteViewFence } from "./remote-view-input.js";
import { createHubScreencast, type RemoteViewScreencast } from "./remote-view-screencast.js";
import {
  RemoteViewLeaseStore,
  leaseKeys,
  loadLeases,
  recheckLeaseTarget,
  saveLeases,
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
import {
  navigateHistory,
  navigateTo,
  reloadPage,
  switchRemoteTab,
  type RemoteViewNavigationHost,
} from "./remote-view-navigation.js";

export class RemoteViewHub {
  readonly bearerAuth: RemoteViewBearerAuth;
  readonly tokens: RemoteViewSessionTokens;
  readonly epoch = randomUUID();
  private readonly config: RemoteViewConfig;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly leases: Map<string, RemoteViewLease>;
  private readonly leaseStore: RemoteViewLeaseStore;
  private readonly revokedJtis = new Set<string>();
  private readonly unsubscribe: () => void;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: RemoteViewHubDeps) {
    this.config = deps.config;
    this.now = deps.now ?? (() => Date.now());
    this.bearerAuth = new RemoteViewBearerAuth(deps.config.bearerTokens);
    this.tokens = new RemoteViewSessionTokens(deps.config.signingKey, this.now);
    this.leaseStore = deps.leaseStore ?? new RemoteViewLeaseStore();
    this.leases = loadLeases(this.leaseStore, deps.gate);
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
    return { session: this.summaryOf(session), payload };
  }

  async createSession(input: {
    principal: RemoteViewPrincipal;
    tabId?: number;
    browser?: string;
  }): Promise<RemoteViewCreated> {
    const principal = input.principal;
    this.assertCreateAllowed(principal);
    const context = await this.resolveNewSession(principal, input);
    const scopes = [...principal.scopes];
    const sessionId = randomUUID().slice(0, 12);
    const issued = this.tokens.issue({
      sessionId,
      subject: principal.subject,
      scopes,
      ...(principal.tabs ? { tabs: principal.tabs } : {}),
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
      tokenJti: issued.payload.jti,
      browserClientId: context.resolved.target.clientInstanceId,
      target: context.resolved.target,
      chatId: context.resolved.chatId,
      title: context.resolved.title ?? context.selected.title,
      url: context.selected.url,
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
    this.sessions.set(session.id, session);
    if (context.lease) {
      this.leases.set(context.key, { ...context.lease, sessionId: session.id });
      saveLeases(this.leaseStore, this.leases);
    }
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

  private assertCreateAllowed(principal: RemoteViewPrincipal): void {
    if (principal.kind !== "bearer" || !hasRemoteViewScope(principal, "view"))
      throw new RemoteViewError(403, "view scope required");
    if (this.sessions.size >= this.config.maxSessions)
      throw new RemoteViewError(429, "too many remote-view sessions");
  }

  private async resolveNewSession(
    principal: RemoteViewPrincipal,
    input: { tabId?: number; browser?: string },
  ): Promise<{
    selected: RemoteViewTab;
    resolved: ResolvedHandoffTab;
    key: string;
    lease: RemoteViewLease | undefined;
  }> {
    const tabs = this.tabsForPrincipal(principal, input.browser);
    const selected = this.selectTab(tabs, input.tabId);
    if (!selected) throw new RemoteViewError(404, "no drivable tab available");
    if (principal.tabs && !principal.tabs.includes(selected.tabId))
      throw new RemoteViewError(403, "tab is not allowed for this token");
    let resolved: ResolvedHandoffTab;
    try {
      resolved = await this.deps.resolveTarget(selected.tabId, selected.browser ?? input.browser);
    } catch {
      throw new RemoteViewError(404, "tab unavailable");
    }
    const key = targetIdentity(resolved.target);
    if ([...this.sessions.values()].some((session) => targetIdentity(session.target) === key))
      throw new RemoteViewError(409, "tab already has a remote-view session");
    const lease = this.leases.get(key);
    if (this.deps.gate.isPaused(key) && !lease)
      throw new RemoteViewError(409, "tab is busy with a hand-off or another takeover");
    if (lease && lease.targetKey !== key)
      throw new RemoteViewError(409, "tab has a different human lease");
    return { selected, resolved, key, lease };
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
    return [...this.sessions.values()].map((session) => this.summaryOf(session));
  }

  listTabsForPrincipal(principal: RemoteViewPrincipal, browser?: string): RemoteViewTab[] {
    return this.tabsForPrincipal(principal, browser);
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
    const verified = this.tokens.verify(token, this.now());
    if (!verified || this.revokedJtis.has(verified.jti))
      throw new RemoteViewError(401, "unauthorized");
    const session = this.sessions.get(sessionId);
    if (!session || session.locked || session.tokenJti !== verified.jti)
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
    // Disconnect locks the viewer but never releases a human lease.
    this.lockSession(sessionId, "disconnect");
  }

  handleViewerMessage(sessionId: string, raw: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.locked) return;
    if (raw.length > this.config.maxMessageBytes)
      return this.sendError(session, "message too large");
    this.touch(session.id);
    const action = this.parseViewerAction(session, raw);
    if (!action) return;
    if (action.kind === "ping") {
      if (action.fence.seq !== undefined && !this.acceptFence(session, action.fence, true)) return;
      return this.sendState(session);
    }
    if (!this.acceptFence(session, action.fence, false)) return;
    if (session.draining) return this.sendError(session, "agent work is draining");
    if (action.kind === "input") return this.dispatchInput(session, action.commands);
    if (!hasRemoteViewScope(session, "control")) return this.sendError(session, "control required");
    this.dispatchControl(session, action);
  }

  private dispatchInput(
    session: Session,
    commands: readonly { method: string; params: Record<string, unknown> }[],
  ): void {
    if (!hasRemoteViewScope(session, "control")) return this.sendError(session, "control required");
    for (const command of commands)
      this.deps.cdp.fire(session.target, command.method, command.params);
  }

  private parseViewerAction(
    session: Session,
    raw: string,
  ): ReturnType<typeof parseRemoteViewMessage> | undefined {
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      this.sendError(session, "invalid input");
      return undefined;
    }
    try {
      return parseRemoteViewMessage(candidate, session.viewport);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      this.sendError(
        session,
        message.startsWith("INVALID_REMOTE_VIEW_INPUT:") ? message : "invalid input",
      );
      return undefined;
    }
  }

  private dispatchControl(
    session: Session,
    action: Exclude<ReturnType<typeof parseRemoteViewMessage>, { kind: "input" | "ping" }>,
  ): void {
    if (action.kind === "takeover") return void this.takeover(session);
    if (action.kind === "handback") return void this.handback(session);
    if (action.kind === "tab-switch") {
      void switchRemoteTab(this.navHost(), session, action.tabId).catch(() => {
        if (!session.locked) this.sendError(session, "tab switch failed");
      });
      return;
    }
    if (action.kind === "navigate") return void navigateTo(this.navHost(), session, action.url);
    if (action.kind === "back" || action.kind === "forward")
      return void navigateHistory(this.navHost(), session, action.kind === "back" ? -1 : 1);
    void reloadPage(this.navHost(), session);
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
    if (session.viewer) this.send(session, { type: "state", state: "locked", reason });
    const viewer = session.viewer;
    session.viewer = null;
    if (viewer?.isOpen()) viewer.close(4001, "locked");
    this.stopCast(session);
    this.deps.cdp.release(session.target);
    // Deliberately no gate.resume here: the durable human lease stays held until handback.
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
    if (session.draining) return this.sendError(session, "agent work is draining");
    const key = targetIdentity(session.target);
    if (this.leases.has(key)) return this.sendError(session, "tab is busy");
    if (!this.deps.gate.begin(key)) return this.sendError(session, "tab is busy");
    const pausedKeys = await this.pauseProfile(session, key);
    if (session.locked) {
      for (const paused of pausedKeys) this.deps.gate.resume(paused);
      return;
    }
    session.mode = "user";
    session.pausedBySession = true;
    session.draining = true;
    session.targetGen += 1;
    this.leases.set(key, {
      targetKey: key,
      clientInstanceId: session.target.clientInstanceId,
      tabId: session.target.tabId,
      title: session.title,
      url: session.url,
      acquiredAt: this.now(),
      sessionId: session.id,
      pausedKeys,
    });
    saveLeases(this.leaseStore, this.leases);
    this.safeLog(`remote-view: human lease acquired tab=${session.target.tabId}`);
    await this.drainTakeover(key);
    if (session.locked || session.mode !== "user") return;
    session.draining = false;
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

  private async pauseProfile(session: Session, key: string): Promise<string[]> {
    const pausedKeys = [key];
    for (const sibling of this.deps.listTabs(session.browserClientId)) {
      if (sibling.tabId === session.target.tabId) continue;
      try {
        const resolved = await this.deps.resolveTarget(sibling.tabId, session.browserClientId);
        if (resolved.target.clientInstanceId !== session.browserClientId) continue;
        const siblingKey = targetIdentity(resolved.target);
        if (siblingKey === key || this.leases.has(siblingKey)) continue;
        if (!this.deps.gate.isPaused(siblingKey) && this.deps.gate.begin(siblingKey))
          pausedKeys.push(siblingKey);
      } catch {
        // A tab that disappeared mid-takeover is not paused.
      }
    }
    return pausedKeys;
  }

  private async handback(session: Session): Promise<void> {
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
    const recheck = await recheckLeaseTarget(session, lease, this.deps);
    if (session.locked) return;
    if (!recheck) {
      if (!this.deps.gate.isPaused(key)) this.deps.gate.begin(key);
      this.sendError(session, "handback recheck failed");
      return;
    }
    for (const paused of lease.pausedKeys) this.deps.gate.resume(paused);
    this.leases.delete(key);
    saveLeases(this.leaseStore, this.leases);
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
      persistLeases: () => saveLeases(this.leaseStore, this.leases),
      stopCast: (session) => this.stopCast(session),
      startCast: (session) => this.startCast(session),
      sendState: (session) => this.sendState(session),
      sendError: (session, message) => this.sendError(session, message),
      tabAllowed: (session, tabId) => this.tabAllowed(session, tabId),
      hasOtherSession: (key, sessionId) =>
        [...this.sessions.values()].some(
          (other) => other.id !== sessionId && targetIdentity(other.target) === key,
        ),
      updateLeaseState: (session) => updateLeaseState(this.leaseStore, this.leases, session),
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
    return {
      type: "state",
      state: override ?? (session.viewer?.isOpen() ? "live" : "waiting"),
      mode: session.mode,
      paused: session.pausedBySession,
      tabId: session.target.tabId,
      title: session.title,
      url: session.url,
      tabs: this.tabsForSession(session),
      expiresAt: session.expiresAt,
      idleTimeoutMs: this.config.idleTimeoutMs,
      epoch: this.epoch,
      targetGen: session.targetGen,
      viewportGen: session.viewportGen,
      draining: session.draining,
    };
  }

  private tabsForPrincipal(principal: RemoteViewPrincipal, browser?: string): RemoteViewTab[] {
    const tabs = this.deps.listTabs(browser);
    if (!principal.tabs) return tabs;
    return tabs.filter((tab) => principal.tabs?.includes(tab.tabId));
  }

  private tabsForSession(session: Session): RemoteViewTab[] {
    return this.deps
      .listTabs(session.browserClientId)
      .filter((tab) => this.tabAllowed(session, tab.tabId));
  }

  private tabAllowed(session: Session, tabId: number): boolean {
    if (session.allowedTabs && !session.allowedTabs.includes(tabId)) return false;
    return this.deps.listTabs(session.browserClientId).some((tab) => tab.tabId === tabId);
  }

  private selectTab(
    tabs: RemoteViewTab[],
    requested: number | undefined,
  ): RemoteViewTab | undefined {
    if (requested !== undefined) {
      if (!Number.isSafeInteger(requested) || requested < 0) return undefined;
      return tabs.find((tab) => tab.tabId === requested);
    }
    return tabs.find((tab) => tab.active) ?? tabs[0];
  }

  private summaryOf(session: Session): RemoteViewSessionSummary {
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

  private ensureSweeper(): void {
    this.sweeper ??= setInterval(() => this.sweep(), this.config.idleSweepMs);
    this.sweeper.unref?.();
  }

  private safeLog(line: string): void {
    if (!this.deps.log) return;
    this.deps.log(redactSecrets(line, this.bearerAuth.secretValues));
  }
}

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

function sameViewport(left: HandoffViewport, right: HandoffViewport): boolean {
  const leftScale = left.deviceScaleFactor ?? 1;
  const rightScale = right.deviceScaleFactor ?? 1;
  return (
    Math.abs(left.width - right.width) < 1 &&
    Math.abs(left.height - right.height) < 1 &&
    Math.abs(leftScale - rightScale) < 0.01
  );
}
