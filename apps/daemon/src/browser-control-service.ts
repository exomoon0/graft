import { sendBrowserRequest, type BrowserPending } from "./browser-operation-pending.js";
import { requiresBrowserActions, requiresBrowserRuntime } from "./browser-capabilities.js";
import { randomUUID } from "node:crypto";
import type { PendingTab } from "./attention-queue.js";
import { WebSocket } from "ws";
import {
  BrowserExecutorRequestSchema,
  NativeChatOpenedSchema,
  NativeChatTypedSchema,
  BrowserOperationResultSchema,
  readableSchemaError,
  type BrowserExecutorResult,
  type BrowserStep,
  type BrowserTargetKey,
} from "@graft/protocol";
import { executeBrowserBatch } from "./browser-batch.js";
import { isWriteStep } from "./browser-step-write.js";
import {
  BrowserCodeCells,
  type WaitingOnUser,
  type BrowserCodeCellInput,
} from "./browser-code-cells.js";
import { DomainPacer, hostOfUrl } from "./domain-pacing.js";
import type { SiteScriptService } from "./site-script-service.js";
import { BrowserCdpLink, HANDOFF_PAUSED_DETAIL } from "./browser-cdp-link.js";
import type { TabHandoffHub } from "./tab-handoff.js";
import { BrowserRealmServer } from "@browserkit/engine/code-realm-server";
import { createManagedLoopbackHandler } from "./loopback-cdp.js";
import { HealthPings, type HealthReport } from "./health-ping.js";
import { reportedExtensionBuild } from "./extension-build.js";
import { BrowserInventoryRegistry } from "./browser-inventory-registry.js";
import {
  activeOwnerChats,
  adoptPopup,
  broadcastRelease,
  browserWaitMs,
  contextStale,
  CROSS_SESSION_HINT,
  drivableTab,
  drivableTabUrl,
  restrictedStepFailure,
  foreignAgentOwner,
  listBrowserTabs,
  namedOpenStep,
  targetIdentity,
  sameTarget,
  type HandoffAnswer,
} from "./browser-control-values.js";
type TargetedStep = Exclude<BrowserStep, { op: "listTabs" | "openTab" | "attachTab" }>;
type Ownership = "borrowed" | "agent-created";
type AcquisitionSource = "user-context" | "user-picker" | "agent-open";
interface Association {
  target: BrowserTargetKey;
  ownership: Ownership;
  source: AcquisitionSource;
}
export class BrowserControlService {
  private inventories: BrowserInventoryRegistry | undefined;
  private readonly executors = new Map<string, WebSocket>();
  /** When the last browser went away: a recent drop is worth waiting for, none is not. */
  private lastDrop: number | undefined;
  private readonly pending = new Map<string, BrowserPending>();
  private readonly associations = new Map<string, Map<string, Association>>();
  private readonly claims = new Map<string, string>();
  /** graft run --browser: chat id → the one browser (clientInstanceId) the chat may use. */
  private readonly pins = new Map<string, string>();
  private claimGeneration = 0;
  private readonly pacer = new DomainPacer();
  private readonly lastActive = new Map<string, number>();
  private scripts: SiteScriptService | undefined;
  private readonly scriptClients = new Set<string>();
  private readonly actionClients = new Map<string, boolean>();
  private readonly runtimeClients = new Set<string>();
  private readonly codeClients = new Set<string>();
  private startupTidied = new Set<string>();
  private startupTidy = false;
  private ownerTitles: ((chatId: string) => string | undefined) | undefined;
  private readonly cdpLink = new BrowserCdpLink({
    socketFor: (id) => this.executors.get(id),
    sockets: () => this.executorSockets(),
    clientIdOf: (socket) => this.clientIdOf(socket),
    ownerChatId: (target) => BrowserCdpLink.ownerOf(this.associations, target),
    inventories: () => this.inventories,
    clientIds: () => [...this.executors.keys()],
  });
  private readonly health = new HealthPings();
  /** browser_code realms, one host per browser; it outlives that browser's reconnects. */
  private readonly realmServers = new Map<string, BrowserRealmServer>();
  private readonly realmOf = new WeakMap<WebSocket, BrowserRealmServer>();
  private readonly cells = new BrowserCodeCells((chatId, target) =>
    this.setAssociation(chatId, target, "agent-created", "agent-open"),
  );
  constructor(private readonly dataRoot?: string) {}
  useSiteScripts(scripts: SiteScriptService): void {
    this.scripts = scripts;
  }
  /** How a chat names its tab group; routines and sessions prefix themselves. */
  useOwnerTitles(lookup: (chatId: string) => string | undefined): void {
    this.ownerTitles = lookup;
  }
  activeCellCount(): number {
    return this.cells.activeCount();
  }
  setDomainPaceMs(ms: number): number {
    return this.pacer.setPaceMs(ms);
  }
  private activeOwners(): Set<string> {
    return activeOwnerChats(this.cells.activeChats(), this.lastActive, Date.now());
  }
  private foreignOwner(target: BrowserTargetKey, requester: string): string | undefined {
    return foreignAgentOwner(this.associations, this.activeOwners(), target, requester);
  }
  /** Chats whose open cell waits on the user (a hand-off), with what it asked. */
  waitingChats(): Map<string, WaitingOnUser> {
    return this.cells.waitingChats();
  }
  resyncScripts(clientId: string): void {
    const socket = this.executors.get(clientId);
    if (this.scriptClients.has(clientId) && socket?.readyState === WebSocket.OPEN)
      this.scripts?.sync(clientId, socket);
  }
  targetUrl(chatId: string, target: BrowserTargetKey): string {
    if (!this.getAssociation(chatId, target))
      throw new Error("Attach the exact browser target first.");
    const tab = this.inventories?.findTarget(target);
    if (!tab) throw new Error("TARGET_LOST");
    return drivableTabUrl(tab);
  }
  useInventories(inventories: BrowserInventoryRegistry): void {
    this.inventories = inventories;
  }
  /** Keeps a chat in one browser: its tab opens and its code runs only there. */
  pinChat(chatId: string, clientInstanceId: string): void {
    this.pins.set(chatId, clientInstanceId);
  }
  /** The one browser a chat works in: its pin, else the only connected browser its tabs are in. Routines created in the chat inherit it, so their checks never hit AMBIGUOUS_BROWSER. */
  browserForChat(chatId: string): string | undefined {
    const pinned = this.pins.get(chatId);
    if (pinned) return pinned;
    const used = new Set(
      [...(this.associations.get(chatId)?.values() ?? [])].map((a) => a.target.clientInstanceId),
    );
    return used.size === 1 ? [...used][0] : undefined;
  }
  /** The browser showing `tabId` right now (trigger cells pin themselves to it). */
  browserForTabId(tabId: number): string | undefined {
    return this.inventories?.findClientForTab(tabId);
  }
  /** Pins a chat to the browser it was typed in, unless it already has one (graft run --browser). */
  claimChat(chatId: string, clientInstanceId: string): void {
    if (!this.pins.has(chatId)) this.pins.set(chatId, clientInstanceId);
  }
  /** Each tab with a pending hand-off, with its browser: the "Waiting on you" queue's input. */
  pendingTabs(): PendingTab[] {
    return [...this.executors.keys()].flatMap((clientInstanceId) =>
      (this.inventories?.get(clientInstanceId)?.tabs ?? []).flatMap((tab) =>
        tab.handoff
          ? [{ clientInstanceId, tabId: tab.target.tabId, url: tab.url, handoff: tab.handoff }]
          : [],
      ),
    );
  }
  /** Answers a pending hand-off for the user; false when that browser is not connected. */
  answerHandoff(clientInstanceId: string, tabId: number, answer: HandoffAnswer): boolean {
    const socket = this.executors.get(clientInstanceId);
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ kind: "browser.code.handoff-answer", tabId, answer }));
    return true;
  }
  /** Hand-offs the browsers report pending, oldest first ("Waiting on you" in status). */
  pendingHandoffs(): { message: string; startedAt: number }[] {
    return [...this.executors.keys()]
      .flatMap((id) => this.inventories?.get(id)?.tabs ?? [])
      .flatMap((tab) => (tab.handoff ? [tab.handoff] : []))
      .sort((a, b) => a.startedAt - b.startedAt);
  }
  connectedBrowsers(): { clientInstanceId: string; urls: string[] }[] {
    return [...this.executors.keys()].map((clientInstanceId) => ({
      clientInstanceId,
      urls: this.inventories?.get(clientInstanceId)?.tabs.map((tab) => tab.url) ?? [],
    }));
  }
  /** The open sockets a chat may use: only its pinned browser, else every connected one. */
  private socketsFor(chatId: string): WebSocket[] {
    const pin = this.pins.get(chatId);
    const sockets = pin ? [this.executors.get(pin)] : [...this.executors.values()];
    return sockets.filter((socket): socket is WebSocket => socket?.readyState === WebSocket.OPEN);
  }
  /** The browser a chat runs in: its pinned one, else the only connected one, else none. */
  browserOf(chatId: string): string | undefined {
    const pin = this.pins.get(chatId);
    if (pin) return pin;
    const connected = [...this.executors.keys()];
    return connected.length === 1 ? connected[0] : undefined;
  }
  /**
   * The browser this chat's own browser code would run in right now: its pin, else the browser its attached tabs are in. A worker chat started by this one (site_mapper, crawl) copies it, so it never meets AMBIGUOUS_BROWSER where its parent did not.
   */
  codeBrowserOf(chatId: string): string | undefined {
    return this.pickCodeClient(chatId).clientInstanceId;
  }
  /** Browser ids a chat may use, of those given: only its pinned one when it has one. */
  private allowedFor(chatId: string, ids: string[]): string[] {
    const pin = this.pins.get(chatId);
    return pin ? ids.filter((id) => id === pin) : ids;
  }
  isInstanceAvailable(clientInstanceId: string): boolean {
    return this.executors.has(clientInstanceId) && !!this.inventories?.get(clientInstanceId);
  }
  attachContext(
    chatId: string,
    target: BrowserTargetKey,
    capturedUrl: string,
  ): "attached" | "stale" | "lost" | "offline" {
    if (!this.inventories) return "offline";
    if (!this.connected(target.clientInstanceId)) return "offline";
    const tab = this.inventories.findTarget(target);
    if (!tab || !drivableTab(tab)) return "lost";
    if (contextStale(tab.url, capturedUrl)) return "stale";
    this.setAssociation(chatId, target, "borrowed", "user-context");
    return "attached";
  }
  connectExecutor(
    clientInstanceId: string,
    socket: WebSocket,
    supportsScripts = false,
    supportsActions = false,
    supportsRuntime = false,
    supportsCode = false,
  ): void {
    if (supportsCode) this.codeClients.add(clientInstanceId);
    else this.codeClients.delete(clientInstanceId);
    this.actionClients.set(clientInstanceId, supportsActions);
    if (supportsRuntime) this.runtimeClients.add(clientInstanceId);
    else this.runtimeClients.delete(clientInstanceId);
    if (supportsScripts) this.scriptClients.add(clientInstanceId);
    else this.scriptClients.delete(clientInstanceId);
    this.executors.set(clientInstanceId, socket);
    this.cells.rebind(clientInstanceId, socket);
    const realms =
      this.realmServers.get(clientInstanceId) ??
      new BrowserRealmServer(
        undefined,
        this.dataRoot
          ? createManagedLoopbackHandler(this.dataRoot, clientInstanceId)
          : undefined,
      );
    this.realmServers.set(clientInstanceId, realms);
    this.realmOf.set(socket, realms);
    this.resyncScripts(clientInstanceId);
    this.tidyOnStartup(clientInstanceId, socket);
    for (const hook of this.connectedHooks) hook(clientInstanceId, socket);
    this.cdpLink.browserReconnected(clientInstanceId);
    socket.once("close", () => {
      realms.socketClosed(socket);
      if (this.executors.get(clientInstanceId) === socket) {
        this.lastDrop = Date.now();
        this.cdpLink.browserDisconnected(clientInstanceId);
        this.executors.delete(clientInstanceId);
        this.actionClients.delete(clientInstanceId);
        this.runtimeClients.delete(clientInstanceId);
        this.scriptClients.delete(clientInstanceId);
        this.codeClients.delete(clientInstanceId);
      }
      for (const pending of this.pending.values())
        if (pending.socket === socket)
          setTimeout(() => pending.finish(undefined, "BROWSER_OFFLINE"), 60_000);
    });
  }
  /** CDP, browser_code realm, cell and popup frames, each owned by its own handler. */
  private routedFrame(candidate: unknown, socket: WebSocket): boolean {
    if (this.cdpLink.handleCdpFrame(candidate, socket)) return true;
    if (this.realmOf.get(socket)?.handle(candidate, socket)) return true;
    if (this.cells.handle(candidate, socket)) return true;
    return this.adoptPopup(candidate, socket);
  }
  handleExecutorResult(candidate: unknown, socket: WebSocket): boolean {
    if (this.routedFrame(candidate, socket)) return true;
    const parsed = BrowserOperationResultSchema.safeParse(candidate);
    if (!parsed.success) return false;
    const pending = this.pending.get(parsed.data.requestId);
    if (!pending || pending.socket !== socket || pending.operationId !== parsed.data.operationId)
      return true;
    if (parsed.data.ok) pending.finish(parsed.data.result);
    else
      pending.finish(
        undefined,
        parsed.data.code === "DAEMON_OFFLINE" ? "BROWSER_OFFLINE" : parsed.data.code,
        parsed.data.detail,
      );
    return true;
  }
  async execute(
    chatId: string,
    toolCallId: string,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    this.lastActive.set(chatId, Date.now());
    const special = this.executeSpecial(chatId, toolCallId, raw, signal);
    if (special) return special;
    if (signal?.aborted) return JSON.stringify({ error: "CANCELLED" });
    const abort = () => this.release(chatId);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await executeBrowserBatch(
        raw,
        toolCallId,
        (id, step, timeout) => this.executeStep(chatId, toolCallId, id, step, timeout),
        signal,
      );
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  private executeSpecial(
    chatId: string,
    callId: string,
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<string> | undefined {
    if (typeof raw !== "object" || raw === null) return;
    if ("browserInfo" in raw && raw.browserInfo === true)
      return Promise.resolve(
        JSON.stringify({
          clientInstanceIds: this.allowedFor(chatId, [...this.executors.keys()]).filter((id) =>
            this.isInstanceAvailable(id),
          ),
        }),
      );
    if ("siteScript" in raw)
      return (
        this.scripts?.execute(chatId, callId, raw.siteScript, signal) ??
        Promise.resolve(JSON.stringify({ error: "UNSUPPORTED" }))
      );
    if ("codeCell" in raw)
      return this.runCode(chatId, callId, raw.codeCell as BrowserCodeCellInput, signal);
    if ("release" in raw && raw.release === true)
      return this.releaseRequest(chatId, raw as { reset?: unknown; tidy?: unknown });
    return;
  }
  private releaseRequest(
    chatId: string,
    raw: { reset?: unknown; tidy?: unknown },
  ): Promise<string> {
    this.release(chatId, raw.reset === true, raw.tidy === true);
    return Promise.resolve(JSON.stringify({ released: true }));
  }
  private async runCode(
    chatId: string,
    toolCallId: string,
    input: BrowserCodeCellInput,
    signal?: AbortSignal,
  ): Promise<string> {
    const deadline = Date.now() + browserWaitMs(this.lastDrop);
    let { clientInstanceId, available } = this.pickCodeClient(chatId);
    // Waiting helps a browser that is reconnecting; several connected ones answer at once. With
    // no browser at all, the cell fails within seconds instead of a minute.
    while (!clientInstanceId && !available.length && !signal?.aborted && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 250));
      ({ clientInstanceId, available } = this.pickCodeClient(chatId));
    }
    if (!clientInstanceId) return this.codeUnavailable(available);
    const socket = this.executors.get(clientInstanceId);
    if (!socket) return JSON.stringify({ error: "BROWSER_OFFLINE" });
    const targets = this.liveTargets(chatId).filter((t) => t.clientInstanceId === clientInstanceId);
    if (await this.cdpLink.holdCodeTargets(targets, deadline))
      return JSON.stringify({ error: "HANDOFF_PAUSED", detail: HANDOFF_PAUSED_DETAIL });
    try {
      return JSON.stringify(
        await this.cells.run(
          socket,
          clientInstanceId,
          chatId,
          toolCallId,
          targets,
          this.namedCell(chatId, input),
          signal,
        ),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return JSON.stringify({ error: readableSchemaError(message) ?? message });
    }
  }
  private pickCodeClient(chatId: string): { clientInstanceId?: string; available: string[] } {
    const associated = [...(this.associations.get(chatId)?.values() ?? [])].map((a) => a.target);
    const available = this.allowedFor(chatId, [...this.codeClients]).filter((id) =>
      this.isInstanceAvailable(id),
    );
    const preferred = associated
      .map((target) => target.clientInstanceId)
      .find((id) => available.includes(id));
    return {
      available,
      ...(preferred
        ? { clientInstanceId: preferred }
        : available.length === 1
          ? { clientInstanceId: available[0] }
          : {}),
    };
  }
  private codeUnavailable(available: string[]): string {
    return JSON.stringify({
      error: available.length ? "AMBIGUOUS_BROWSER" : "BROWSER_OFFLINE",
      detail: available.length
        ? "Several browsers are connected: pick one (graft tool/repl --browser <name>, names from graft browsers), or attach a tab from the intended browser first."
        : "Chrome is not connected to Graft. Open Chrome with the Graft extension loaded (graft setup installs it), or reload Graft in chrome://extensions, then try again.",
    });
  }
  private namedCell(chatId: string, input: BrowserCodeCellInput): BrowserCodeCellInput {
    // No default space is stamped here: where a new tab goes is the browser's tabMode in
    // Chrome (shared group in the user's window by default), and a cell that named its own
    // space keeps it. Only the group title is filled in.
    const title = input.ownerTitle ?? this.ownerTitles?.(chatId);
    return title ? { ...input, ownerTitle: title } : input;
  }
  tidyChat(chatId: string): void {
    broadcastRelease(this.executors.values(), { chatId, reset: false, tidy: true });
  }
  /** A routine check ended: close every tab it opened, even if its cell's cleanup never ran. */
  closeChatTabs(chatId: string): void {
    broadcastRelease(this.executors.values(), { chatId, reset: false, closeAll: true });
  }
  tidyOnStartup(clientInstanceId: string, socket: WebSocket): void {
    if (!this.startupTidy || this.startupTidied.has(clientInstanceId)) return;
    this.startupTidied.add(clientInstanceId);
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ kind: "browser.tidy" }));
  }
  /** Connect reactions (password-saving sync, trigger listening): each registered hook runs. */
  private readonly connectedHooks: ((browserId: string, socket: WebSocket) => void)[] = [];
  /** Runs each time a browser connects (or reconnects) as an executor. Hooks accumulate. */
  onBrowserConnected(hook: (browserId: string, socket: WebSocket) => void): void {
    this.connectedHooks.push(hook);
  }
  enableStartupTidy(): void {
    this.startupTidy = true;
  }
  /** The sockets of the connected browsers, for messages every browser answers on its own. */
  executorSockets(): WebSocket[] {
    return [...this.executors.values()];
  }
  executorSocket(clientInstanceId: string): WebSocket | undefined {
    return this.executors.get(clientInstanceId);
  }
  /**
   * Daemon, then extension, then engine; the engine must echo the nonce on a later turn. The answering socket identifies the executor for its reported-build lookup.
   */
  pingHealth(budgetMs?: number): Promise<HealthReport> {
    return this.health.ping(
      (body) => {
        const socket = this.executorSockets().find((item) => item.readyState === WebSocket.OPEN);
        if (!socket) return false;
        socket.send(JSON.stringify(body));
        return socket;
      },
      budgetMs,
      (socket) => reportedExtensionBuild(socket),
    );
  }
  /** An engine health reply. Other host results are consumed so they do not drop the socket. */
  handleHealthReply(candidate: unknown): boolean {
    return this.health.handleReply(candidate);
  }
  startCdp(port: number, directory: string): Promise<unknown> {
    return this.cdpLink.startCdp(port, directory);
  }
  cdpStatus(): Promise<unknown> {
    return this.cdpLink.cdpStatus();
  }
  stopCdp(): Promise<unknown> {
    return this.cdpLink.stopCdp();
  }
  tabHandoffs(): TabHandoffHub {
    return this.cdpLink.handoffs;
  }
  remoteViewLink = (): BrowserCdpLink => this.cdpLink;
  private clientIdOf(socket: WebSocket): string | undefined {
    return [...this.executors].find(([, item]) => item === socket)?.[0];
  }
  private typing = new Map<
    string,
    (result: { ok: boolean; recording?: boolean; error?: string }) => void
  >();
  /**
   * graft run --typed: one browser opens the chat's tab and types the prompt into its composer; resolves once it is typed (the caller then submits it, so it never counts as the user typing).
   */
  openTypedChat(
    chatId: string,
    typed: string,
  ): Promise<{ ok: boolean; recording?: boolean; error?: string }> {
    const socket = this.socketsFor(chatId)[0];
    if (!socket)
      return Promise.resolve({ ok: false, error: "BROWSER_OFFLINE: no browser connected" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.typing.delete(chatId);
        resolve({ ok: false, error: "TIMEOUT: the chat tab did not type the prompt in 45 s" });
      }, 45_000);
      this.typing.set(chatId, (result) => {
        clearTimeout(timer);
        this.typing.delete(chatId);
        resolve(result);
      });
      socket.send(JSON.stringify({ kind: "native.chat.open", chatId, active: false, typed }));
    });
  }
  /** The extension's native.chat.typed answer to openTypedChat. */
  handleChatTyped(candidate: unknown): boolean {
    const message = NativeChatTypedSchema.safeParse(candidate);
    if (!message.success) return false;
    const { ok, recording, error } = message.data;
    this.typing.get(message.data.chatId)?.({
      ok,
      ...(recording !== undefined ? { recording } : {}),
      ...(error !== undefined ? { error } : {}),
    });
    return true;
  }
  /** Ask the chat's browsers (its pinned one, else all) to show it as a tab; returns how many. */
  openChatTab(chatId: string, active = false): number {
    const sockets = this.socketsFor(chatId);
    for (const socket of sockets)
      socket.send(JSON.stringify({ kind: "native.chat.open", chatId, active }));
    return sockets.length;
  }
  private opening = new Map<string, (tabId: number | undefined) => void>();
  /**
   * graft open: asks the chat's browsers to show its tab, and waits briefly for the tab id the first
   * one answers with. A browser that never answers still counts, just without an id.
   */
  openChatAndWait(chatId: string, active = false): Promise<{ browsers: number; tabId?: number }> {
    const sockets = this.socketsFor(chatId);
    if (!sockets.length) return Promise.resolve({ browsers: 0 });
    return new Promise((resolve) => {
      const finish = (tabId?: number) => {
        clearTimeout(timer);
        this.opening.delete(chatId);
        resolve({ browsers: sockets.length, ...(tabId !== undefined ? { tabId } : {}) });
      };
      const timer = setTimeout(() => finish(), 5_000);
      this.opening.set(chatId, finish);
      for (const socket of sockets)
        socket.send(JSON.stringify({ kind: "native.chat.open", chatId, active }));
    });
  }
  /** The extension's native.chat.opened answer to openChatAndWait: the chat's tab id. */
  handleChatOpened(candidate: unknown): boolean {
    const message = NativeChatOpenedSchema.safeParse(candidate);
    if (!message.success) return false;
    this.opening.get(message.data.chatId)?.(message.data.tabId);
    return true;
  }
  private release(chatId: string, reset = false, tidy = false): void {
    for (const pending of this.pending.values())
      if (pending.chatId === chatId) pending.finish(undefined, "RUN_RESET");
    // Session exit/timeout (reset): forget ownership/pacing too; the extension closes its tabs.
    if (reset) {
      this.associations.delete(chatId);
      this.lastActive.delete(chatId);
      this.pacer.forget(chatId);
    }
    broadcastRelease(this.executors.values(), { chatId, reset, ...(tidy ? { tidy } : {}) });
  }
  private async executeStep(
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: BrowserStep,
    timeoutMs: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    if (!this.inventories) return { code: "DAEMON_OFFLINE" };
    const restricted = restrictedStepFailure(step, this.inventories);
    if (restricted) return restricted;
    if (step.op === "listTabs") return listBrowserTabs(step, this.executors, this.inventories);
    if (step.op === "openTab")
      return this.executeOpenTab(chatId, toolCallId, operationId, step, timeoutMs);
    if (step.op === "attachTab") return this.executeAttachTab(chatId, step);
    const outcome = await this.executeTargetedStep(
      chatId,
      toolCallId,
      operationId,
      step,
      timeoutMs,
    );
    // A tab the browser says is gone leaves `graft tabs` and browser.tabs() now, not whenever a
    // remove delta (which may never come) arrives.
    if (outcome.code === "TARGET_LOST") this.inventories.evict(step.target);
    return outcome;
  }
  private async executeOpenTab(
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: Extract<BrowserStep, { op: "openTab" }>,
    timeoutMs: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    const socket = this.executors.get(step.clientInstanceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return { code: "BROWSER_OFFLINE" };
    if (!this.allowedFor(chatId, [step.clientInstanceId]).length)
      return { code: "BROWSER_OFFLINE", detail: "This chat runs only in its own browser." };
    const named = namedOpenStep<Extract<BrowserStep, { op: "openTab" }>>(
      step,
      step.ownerTitle ?? this.ownerTitles?.(chatId),
    );
    // A fresh tab per open is the isolation default; pacing spaces other sessions' opens apart.
    await this.pacer.acquire(hostOfUrl(step.url), chatId);
    const opened = await this.dispatch(socket, chatId, toolCallId, operationId, named, timeoutMs);
    if (opened.result?.kind === "tab")
      this.setAssociation(chatId, opened.result.tab.target, "agent-created", "agent-open");
    return opened;
  }
  private executeAttachTab(
    chatId: string,
    step: Extract<BrowserStep, { op: "attachTab" }>,
  ): { result?: BrowserExecutorResult; code?: string; detail?: string } {
    const tab = this.inventories?.findTarget(step.target);
    if (!this.connected(step.target.clientInstanceId)) return { code: "BROWSER_OFFLINE" };
    if (!tab || !drivableTab(tab)) return { code: "TARGET_LOST" };
    // Explicit attach is the opt-in share: same tab, ownership stays with its opener, this
    // chat borrows it (ambient first-step borrowing below still refuses foreign tabs).
    this.setAssociation(chatId, step.target, "borrowed", "user-picker");
    return { result: { kind: "tab", tab } };
  }
  private outdatedRuntime(step: TargetedStep): { code: string; detail: string } | undefined {
    if (!this.runtimeAvailable(step))
      return {
        code: "UNSUPPORTED",
        detail: "Reload Graft in chrome://extensions to load the new browser runtime.",
      };
    if (requiresBrowserActions(step) && !this.actionClients.get(step.target.clientInstanceId))
      return {
        code: "UNSUPPORTED",
        detail:
          "The extension still has the older browser executor loaded. Reload Graft in chrome://extensions, then retry this browser task.",
      };
    return undefined;
  }
  private async executeTargetedStep(
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: TargetedStep,
    timeoutMs: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    const outdated = this.outdatedRuntime(step);
    if (outdated) return outdated;
    if (await this.cdpLink.holdTarget(step.target, timeoutMs))
      return { code: "HANDOFF_PAUSED", detail: HANDOFF_PAUSED_DETAIL };
    return this.dispatchTargetedStep(chatId, toolCallId, operationId, step, timeoutMs);
  }
  private async dispatchTargetedStep(
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: TargetedStep,
    timeoutMs: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    const tab = this.inventories?.findTarget(step.target);
    if (!tab || !drivableTab(tab)) return { code: "TARGET_LOST" };
    // A user tab is borrowable on its first step; another active session's tab is refused.
    if (!this.getAssociation(chatId, step.target)) {
      if (this.foreignOwner(step.target, chatId))
        return { code: "CLAIM_CONFLICT", detail: CROSS_SESSION_HINT };
      this.setAssociation(chatId, step.target, "borrowed", "user-picker");
    }
    const socket = this.executors.get(step.target.clientInstanceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return { code: "BROWSER_OFFLINE" };
    // Polling an event subscription only reads its buffer, so it neither takes nor waits for the
    // tab's claim (a long poll would otherwise block every action on the tab).
    if (step.op === "event" && step.action !== "subscribe")
      return this.dispatch(
        socket,
        chatId,
        toolCallId,
        operationId,
        step,
        timeoutMs,
        randomUUID(),
        Math.max(1, this.claimGeneration),
        tab.documentEpoch,
      );
    if (!isWriteStep(step))
      return this.dispatch(
        socket,
        chatId,
        toolCallId,
        operationId,
        step,
        timeoutMs,
        undefined,
        undefined,
        tab.documentEpoch,
      );
    return this.claimedDispatch(
      socket,
      chatId,
      toolCallId,
      operationId,
      step,
      timeoutMs,
      tab.documentEpoch,
    );
  }
  private async claimedDispatch(
    socket: WebSocket,
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: TargetedStep,
    timeoutMs: number,
    documentEpoch: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    const key = targetIdentity(step.target);
    if (this.claims.has(key)) return { code: "CLAIM_CONFLICT" };
    const claimId = randomUUID();
    const claimGeneration = (this.claimGeneration = Math.max(
      this.claimGeneration + 1,
      Date.now() * 1000,
    ));
    this.claims.set(key, claimId);
    try {
      return await this.dispatch(
        socket,
        chatId,
        toolCallId,
        operationId,
        step,
        timeoutMs,
        claimId,
        claimGeneration,
        documentEpoch,
      );
    } finally {
      if (this.claims.get(key) === claimId) this.claims.delete(key);
    }
  }

  private async dispatch(
    socket: WebSocket,
    chatId: string,
    toolCallId: string,
    operationId: string,
    step: BrowserStep,
    timeoutMs: number,
    claimId?: string,
    claimGeneration?: number,
    expectedDocumentEpoch?: number,
  ): Promise<{ result?: BrowserExecutorResult; code?: string; detail?: string }> {
    const request = BrowserExecutorRequestSchema.parse({
      kind: "browser.operation",
      requestId: randomUUID(),
      operationId,
      toolCallId,
      chatId,
      step,
      ...(claimId ? { claimId, claimGeneration, expectedDocumentEpoch } : {}),
    });
    return sendBrowserRequest(this.pending, socket, request, timeoutMs, () =>
      this.release(request.chatId),
    );
  }
  private adoptPopup(candidate: unknown, socket: WebSocket): boolean {
    return adoptPopup(candidate, {
      socketClientId: this.clientIdOf(socket),
      associated: (chatId, target) => Boolean(this.getAssociation(chatId, target)),
      liveTarget: (target) => this.inventories?.findTarget(target)?.target,
      setAssociation: (chatId, target) =>
        this.setAssociation(chatId, target, "agent-created", "agent-open"),
    });
  }
  private connected = (clientInstanceId: string): boolean =>
    this.executors.get(clientInstanceId)?.readyState === WebSocket.OPEN;
  private runtimeAvailable(step: TargetedStep): boolean {
    return !requiresBrowserRuntime(step) || this.runtimeClients.has(step.target.clientInstanceId);
  }
  private setAssociation(
    chatId: string,
    target: BrowserTargetKey,
    ownership: Ownership,
    source: AcquisitionSource,
  ): void {
    let byTarget = this.associations.get(chatId);
    if (!byTarget) this.associations.set(chatId, (byTarget = new Map()));
    byTarget.set(targetIdentity(target), { target, ownership, source });
  }
  /**
   * The chat's tabs that still exist, newest last, at most the protocol's 64. Closed tabs are
   * forgotten here: a long session must never fill the list with tabs that are gone.
   */
  private liveTargets(chatId: string): BrowserTargetKey[] {
    const byTarget = this.associations.get(chatId);
    if (!byTarget) return [];
    const inventories = this.inventories;
    // A tab is gone only when its browser's tab list is known and no longer has it.
    if (inventories)
      for (const [key, { target }] of byTarget)
        if (inventories.get(target.clientInstanceId) && !inventories.findTarget(target))
          byTarget.delete(key);
    return [...byTarget.values()].map((a) => a.target).slice(-64);
  }
  private getAssociation(chatId: string, target: BrowserTargetKey): Association | undefined {
    const association = this.associations.get(chatId)?.get(targetIdentity(target));
    return association && sameTarget(association.target, target) ? association : undefined;
  }
}

export { browserWaitMs, NO_BROWSER_WAIT_MS, RECONNECT_GRACE_MS } from "./browser-control-values.js";
