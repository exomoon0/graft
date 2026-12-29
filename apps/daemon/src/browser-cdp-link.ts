// The daemon-to-browser link for the two local DevTools channels: the endpoint a local
// DevTools client drives, and the hand-off relay's screencast/input channel. Both ride the
// browser socket the extension already holds: commands go out as `cdp.command`, replies and
// debugger events come back as `cdp.result` / `cdp.event`. This link owns the per-channel
// waiters and event taps so the browser control service only routes frames through it.
import { randomUUID } from "node:crypto";
import type { BrowserTargetKey } from "@graft/protocol";
import { WebSocket } from "ws";
import { CdpService } from "./cdp-service.js";
import { drivableTab, targetIdentity } from "./browser-control-values.js";
import type { BrowserInventoryRegistry } from "./browser-inventory-registry.js";
import {
  TabHandoffHub,
  type HandoffCdpChannel,
  type HandoffHandle,
  type ResolvedHandoffTab,
} from "./tab-handoff.js";

export interface BrowserCdpLinkDeps {
  socketFor(clientInstanceId: string): WebSocket | undefined;
  sockets(): WebSocket[];
  clientIdOf(socket: WebSocket): string | undefined;
  ownerChatId(target: BrowserTargetKey): string | undefined;
  inventories(): BrowserInventoryRegistry | undefined;
  clientIds(): string[];
}

interface Waiter {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

type EventListener = HandoffCdpChannel["onEvent"] extends (handler: infer H) => unknown ? H : never;

/** What a refused-dispatch detail says while a person holds the tab in the viewer. */
export const HANDOFF_PAUSED_DETAIL =
  "A person has this tab in a live hand-off viewer; hand the tab back there and the agent resumes. Nothing was sent to the tab meanwhile.";

const HANDOFF_CDP_TIMEOUT_MS = 10_000;

export class BrowserCdpLink {
  private cdpService: CdpService | undefined;
  private readonly waiters = new Map<string, Waiter>();
  /** Browser tabs a hand-off has bound (`cdp.bind` sent, not yet released), as `clientId/tabId`. */
  private readonly handedOffTabs = new Set<string>();
  /** Refcounted short-lived CDP sessions (e.g. carryover) bound via `cdpSession()`, as `clientId/tabId`. */
  private readonly sessionTabs = new Map<string, number>();
  /** Short grace window after `cdp.release` so trailing in-flight `cdp.event`/`cdp.detached` frames don't close the extension socket with 1008. */
  private readonly recentlyReleasedTabs = new Map<string, number>();
  private readonly listeners = new Set<EventListener>();
  private readonly presenceListeners = new Set<
    (clientInstanceId: string, connected: boolean) => void
  >();
  readonly handoffs: TabHandoffHub;

  constructor(private readonly deps: BrowserCdpLinkDeps) {
    this.handoffs = new TabHandoffHub({
      cdp: this.channel(),
      resolveTarget: (tabId, browser) => this.resolveHandoffTab(tabId, browser),
    });
  }

  /** Starts or reports the daemon's local DevTools endpoint; calls travel over the browser socket. */
  async startCdp(port: number, directory: string): Promise<unknown> {
    this.cdpService ??= new CdpService((body) => this.sendFirstOpen(body), directory);
    return this.cdpService.start(port);
  }

  cdpStatus(): Promise<unknown> {
    return this.cdpService?.status() ?? Promise.resolve({ running: false });
  }

  stopCdp(): Promise<unknown> {
    return this.cdpService?.stop() ?? Promise.resolve({ running: false });
  }

  /** The endpoint's own replies and events. */
  handleEndpoint(candidate: unknown): boolean {
    return this.cdpService?.handle(candidate) ?? false;
  }

  /**
   * One browser-socket frame for both DevTools channels. The hand-off tap and the endpoint each
   * see the frame (a tab can be on both), and the frame is handled when either channel took it:
   * the tap consumes replies to hand-off commands and events for handed-off tabs, the endpoint
   * consumes its own. A hand-off therefore needs no endpoint to have been started first.
   */
  handleCdpFrame(candidate: unknown, socket: WebSocket): boolean {
    const handedOff = this.tapHandoffFrame(candidate, socket);
    const endpoint = this.handleEndpoint(candidate);
    return handedOff || endpoint;
  }

  /**
   * One browser-socket frame for the hand-off channel: a reply completes its command waiter
   * (including fire-and-forget input replies), and a screencast event fans out to the relay.
   * Events and detach notices for a handed-off tab are consumed here; other tabs fall through
   * to the endpoint router.
   */
  tapHandoffFrame(candidate: unknown, socket: WebSocket): boolean {
    if (!candidate || typeof candidate !== "object") return false;
    const message = candidate as Record<string, unknown>;
    if (message.kind === "cdp.result") return this.settleWaiter(message);
    if (message.kind === "cdp.event") this.fanoutEvent(message, socket);
    if (message.kind !== "cdp.event" && message.kind !== "cdp.detached") return false;
    return this.isHandedOffTab(message, socket);
  }

  private isHandedOffTab(message: Record<string, unknown>, socket: WebSocket): boolean {
    const clientId = this.deps.clientIdOf(socket);
    if (!clientId) return false;
    const key = this.handedOffKey(clientId, Number(message.tabId));
    if (this.handedOffTabs.has(key) || (this.sessionTabs.get(key) ?? 0) > 0) return true;
    const graceUntil = this.recentlyReleasedTabs.get(key);
    if (graceUntil === undefined) return false;
    if (graceUntil > Date.now()) return true;
    this.recentlyReleasedTabs.delete(key);
    return false;
  }

  private settleWaiter(message: Record<string, unknown>): boolean {
    const id = String(message.id ?? "");
    const waiter = this.waiters.get(id);
    if (!waiter) return false;
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(String(message.error)));
    else waiter.resolve(message.result ?? {});
    return true;
  }

  private fanoutEvent(message: Record<string, unknown>, socket: WebSocket): void {
    const clientId = this.deps.clientIdOf(socket);
    if (!clientId) return;
    const params = (message.params ?? {}) as Record<string, unknown>;
    for (const listener of this.listeners)
      listener(
        clientId,
        Number(message.tabId),
        String(message.method ?? ""),
        params,
        message.sessionId,
      );
  }

  /** True when a human hand-off pause is active on `clientInstanceId` (or any browser when omitted). */
  isHandoffPaused(clientInstanceId?: string): boolean {
    const keys = this.handoffs.gate.pausedKeys();
    if (!keys.length) return false;
    if (!clientInstanceId) return true;
    const prefix = `${clientInstanceId}/`;
    return keys.some((key) => key.startsWith(prefix));
  }

  /**
   * Holds one agent step while its tab is handed off, within the step's own time budget.
   * Resolves true when the tab is still held (the caller refuses the step as paused).
   */
  async holdTarget(target: BrowserTargetKey, timeoutMs: number): Promise<boolean> {
    const key = targetIdentity(target);
    if (!this.handoffs.gate.isPaused(key)) return false;
    await this.handoffs.gate.waitResumed(key, timeoutMs);
    return this.handoffs.gate.isPaused(key);
  }

  /** Preserve only tabs with an exact active lease on this browser. */
  private protectedTabs(clientInstanceId: string): number[] {
    return (this.deps.inventories()?.get(clientInstanceId)?.tabs ?? [])
      .filter(({ target }) => this.handoffs.gate.isPaused(targetIdentity(target)))
      .map(({ target }) => target.tabId);
  }

  releaseTabs(body: Record<string, unknown>): void {
    for (const socket of this.deps.sockets()) {
      const id = this.deps.clientIdOf(socket);
      if (!id || socket.readyState !== WebSocket.OPEN) continue;
      const protectedTabIds = this.protectedTabs(id);
      socket.send(
        JSON.stringify({
          kind: "browser.release",
          ...body,
          ...(protectedTabIds.length ? { protectedTabIds } : {}),
        }),
      );
    }
  }

  tidyTabs(socket: WebSocket, clientInstanceId: string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(
      JSON.stringify({
        kind: "browser.tidy",
        protectedTabIds: this.protectedTabs(clientInstanceId),
      }),
    );
  }

  /** Holds a browser-code cell while any of its tabs is handed off, to its wait deadline. */
  async holdCodeTargets(targets: BrowserTargetKey[], deadline: number): Promise<boolean> {
    for (const target of targets) {
      const key = targetIdentity(target);
      if (this.handoffs.gate.isPaused(key))
        await this.handoffs.gate.waitResumed(key, Math.max(0, deadline - Date.now()));
    }
    return targets.some((target) => this.handoffs.gate.isPaused(targetIdentity(target)));
  }

  browserDisconnected(clientInstanceId: string): void {
    const prefix = `${clientInstanceId}/`;
    for (const key of this.handedOffTabs)
      if (key.startsWith(prefix)) this.handedOffTabs.delete(key);
    for (const key of this.sessionTabs.keys())
      if (key.startsWith(prefix)) this.sessionTabs.delete(key);
    for (const key of this.recentlyReleasedTabs.keys())
      if (key.startsWith(prefix)) this.recentlyReleasedTabs.delete(key);
    this.handoffs.browserDisconnected(clientInstanceId);
    for (const listener of this.presenceListeners) listener(clientInstanceId, false);
  }

  browserReconnected(clientInstanceId: string): void {
    this.handoffs.browserReconnected(clientInstanceId);
    for (const listener of this.presenceListeners) listener(clientInstanceId, true);
  }

  /** Other viewers (remote-view) follow browser presence on the same connection lifecycle. */
  onBrowserPresence(handler: (clientInstanceId: string, connected: boolean) => void): () => void {
    this.presenceListeners.add(handler);
    return () => this.presenceListeners.delete(handler);
  }

  /** A separate view of the same CDP channel, for the remote-view relay. */
  remoteViewChannel(): HandoffCdpChannel {
    return this.channel();
  }
  resolveRemoteViewTab(tabId: number, browser?: string): Promise<ResolvedHandoffTab> {
    return this.resolveHandoffTab(tabId, browser);
  }
  /** Drivable tabs for the interactive remote-view strip, optionally within one browser. */
  remoteViewTabs(
    browser?: string,
  ): { tabId: number; title: string; url: string; active: boolean; browser: string }[] {
    return this.deps.clientIds().flatMap((clientId) => {
      if (browser && clientId !== browser && !clientId.startsWith(browser)) return [];
      return (this.deps.inventories()?.get(clientId)?.tabs ?? [])
        .filter((tab) => drivableTab(tab))
        .map((tab) => ({
          tabId: tab.target.tabId,
          title: tab.title,
          url: tab.url,
          active: tab.active,
          browser: clientId,
        }));
    });
  }

  /**
   * A short-lived CDP session for one tab (used by scoped carryover): enables debugger events
   * with cdp.bind, sends commands over the browser socket, and releases on close. Callers must
   * not use it on a tab already held by a live hand-off or remote-view session.
   */
  cdpSession(target: BrowserTargetKey): {
    send(method: string, params?: Record<string, unknown>): Promise<unknown>;
    onEvent(
      handler: (
        clientInstanceId: string,
        tabId: number,
        method: string,
        params: Record<string, unknown>,
        sessionId?: unknown,
      ) => void,
    ): () => void;
    close(): void;
  } {
    const key = this.handedOffKey(target.clientInstanceId, target.tabId);
    const prevCount = this.sessionTabs.get(key) ?? 0;
    this.sessionTabs.set(key, prevCount + 1);
    this.recentlyReleasedTabs.delete(key);
    // Bind on the extension only when transitioning from 0 -> 1 active owners for this tab.
    if (prevCount === 0 && !this.handedOffTabs.has(key)) {
      this.sendTo(target, {
        kind: "cdp.bind",
        tabId: target.tabId,
        chatId: this.chatIdFor(target),
      });
    }
    let closed = false;
    return {
      send: (method, params = {}) => this.command(target, method, params),
      onEvent: (handler) => {
        this.listeners.add(handler);
        return () => this.listeners.delete(handler);
      },
      close: () => {
        if (closed) return;
        closed = true;
        const remaining = (this.sessionTabs.get(key) ?? 1) - 1;
        if (remaining <= 0) {
          this.sessionTabs.delete(key);
          this.recentlyReleasedTabs.set(key, Date.now() + 5_000);
          if (!this.handedOffTabs.has(key)) {
            this.sendTo(target, { kind: "cdp.release", tabId: target.tabId });
          }
        } else {
          this.sessionTabs.set(key, remaining);
        }
      },
    };
  }

  async closeHandoffs(): Promise<void> {
    await this.handoffs.closeAll();
  }

  startHandoff(options: {
    tabId: number;
    browser?: string;
    ttlSeconds?: number;
    bind?: string;
    tunnel?: boolean;
  }): Promise<HandoffHandle> {
    return this.handoffs.start(options);
  }

  /** Resolves a viewer-facing tab id to the exact target one of the connected browsers holds. */
  resolveHandoffTab(tabId: number, browser?: string): Promise<ResolvedHandoffTab> {
    const inventories = this.deps.inventories();
    const matches = this.deps
      .clientIds()
      .flatMap((clientId) =>
        (inventories?.get(clientId)?.tabs ?? []).filter(
          (tab) =>
            tab.target.tabId === tabId &&
            drivableTab(tab) &&
            (!browser || clientId === browser || clientId.startsWith(browser)),
        ),
      );
    if (!matches.length) return Promise.reject(new Error(`TARGET_LOST: no connected tab ${tabId}`));
    if (matches.length > 1)
      return Promise.reject(
        new Error(
          `AMBIGUOUS_TAB: tab ${tabId} is open in ${matches.length} browsers; pass --browser <id prefix from graft browsers>`,
        ),
      );
    const tab = matches[0];
    if (!tab) return Promise.reject(new Error(`TARGET_LOST: no connected tab ${tabId}`));
    return Promise.resolve({
      target: tab.target,
      chatId: this.deps.ownerChatId(tab.target) ?? tab.target.clientInstanceId,
      title: tab.title,
      url: tab.url,
    });
  }

  private channel(): HandoffCdpChannel {
    return {
      bind: (target) => {
        const key = this.handedOffKey(target.clientInstanceId, target.tabId);
        this.handedOffTabs.add(key);
        this.recentlyReleasedTabs.delete(key);
        this.sendTo(target, {
          kind: "cdp.bind",
          tabId: target.tabId,
          chatId: this.chatIdFor(target),
        });
      },
      release: (target) => {
        const key = this.handedOffKey(target.clientInstanceId, target.tabId);
        this.handedOffTabs.delete(key);
        this.recentlyReleasedTabs.set(key, Date.now() + 5_000);
        this.sendTo(target, { kind: "cdp.release", tabId: target.tabId });
      },
      command: (target, method, params) => this.command(target, method, params),
      fire: (target, method, params) => this.fire(target, method, params),
      onEvent: (handler) => {
        this.listeners.add(handler);
        return () => this.listeners.delete(handler);
      },
      connected: (target) =>
        this.deps.socketFor(target.clientInstanceId)?.readyState === WebSocket.OPEN,
    };
  }

  private command(
    target: BrowserTargetKey,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const socket = this.deps.socketFor(target.clientInstanceId);
    if (!socket || socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("BROWSER_OFFLINE: no browser connected"));
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error("HANDOFF_CDP_TIMEOUT: the browser did not answer in time"));
      }, HANDOFF_CDP_TIMEOUT_MS);
      this.waiters.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify(this.commandBody(target, method, params, id)), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.waiters.delete(id);
        reject(new Error("BROWSER_OFFLINE: the browser socket failed"));
      });
    });
  }

  /**
   * One command without waiting for its caller, but not without a waiter: the browser answers
   * every command, and that reply (input, frame ack, cast stop) must settle here instead of
   * falling through as an un-routable frame. The waiter only consumes the reply.
   */
  private fire(target: BrowserTargetKey, method: string, params: Record<string, unknown>): void {
    const socket = this.deps.socketFor(target.clientInstanceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const id = randomUUID();
    const timer = setTimeout(() => this.waiters.delete(id), HANDOFF_CDP_TIMEOUT_MS);
    timer.unref?.();
    this.waiters.set(id, { resolve: () => undefined, reject: () => undefined, timer });
    try {
      socket.send(JSON.stringify(this.commandBody(target, method, params, id)), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.waiters.delete(id);
      });
    } catch {
      clearTimeout(timer);
      this.waiters.delete(id);
    }
  }

  private handedOffKey(clientInstanceId: string, tabId: number): string {
    return `${clientInstanceId}/${tabId}`;
  }

  private commandBody(
    target: BrowserTargetKey,
    method: string,
    params: Record<string, unknown>,
    id: string,
  ): Record<string, unknown> {
    return {
      kind: "cdp.command",
      id,
      chatId: this.chatIdFor(target),
      tabId: target.tabId,
      method,
      params,
    };
  }

  private chatIdFor(target: BrowserTargetKey): string {
    return this.deps.ownerChatId(target) ?? target.clientInstanceId;
  }

  private sendTo(target: BrowserTargetKey, body: Record<string, unknown>): void {
    const socket = this.deps.socketFor(target.clientInstanceId);
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body));
  }

  private sendFirstOpen(body: Record<string, unknown>): void {
    const socket = this.deps.sockets().find((item) => item.readyState === WebSocket.OPEN);
    if (!socket) throw new Error("BROWSER_OFFLINE: no browser connected");
    socket.send(JSON.stringify(body));
  }

  /** The chat that owns a tab, for naming DevTools commands sent in its place. */
  static ownerOf(
    associations: ReadonlyMap<string, ReadonlyMap<string, { target: BrowserTargetKey }>>,
    target: BrowserTargetKey,
  ): string | undefined {
    const key = targetIdentity(target);
    for (const [chatId, byTarget] of associations) if (byTarget.has(key)) return chatId;
    return undefined;
  }
}
