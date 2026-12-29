import { watcherSessionOwner } from "./watcher-session-owner.js";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { WebSocket } from "ws";
import type { TriggerEvent, TriggerRecord } from "@graft/location";
import { migrateAllAbilities } from "@browserkit/site-mapper";
import { openChatStore } from "@graft/store";
import { OriginRateLimiter } from "@graft/utilities";
import { installAttention, type AttentionRuntime } from "./attention-runtime.js";
import { hostIdentity } from "./host-identity.js";
import { createHandoffNotifier } from "./handoff-notify.js";
import { type ActivityCounts } from "./daemon-activity.js";
import { recordRoutineEvent } from "./routine-events.js";
import { installNotificationEvents } from "./web-notifications.js";
import { SiteScriptService } from "./site-script-service.js";
import { browserControlFor } from "./password-saving-sync.js";
import { BrowserControlService } from "./browser-control-service.js";
import { HANDOFF_PAUSED_DETAIL } from "./browser-cdp-link.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { RoutineScheduler } from "./routine-scheduler.js";
import { rateLimitOriginPath, useOriginRateLimiter } from "./origin-rate-limit.js";
import { scopedWatcherSource } from "./routine-tool.js";
import { watcherHistoryCall } from "./watcher-history.js";
import { pinInherited } from "./core-browsers.js";
import { migrateGraftSettings } from "./settings-migration.js";
import { McpClientManager } from "./mcp-client-manager.js";
import { McpCodeBridge } from "./mcp-code-bridge.js";
import {
  browserNamedFor,
  browserParentChat,
  installGraftBrowser,
  siteMapperRequest,
} from "./site-browser.js";
import { createGraftHostHandler, useWatcherHistory } from "./host-requests.js";
import { TriggerBridge, setTriggerSink } from "./trigger-bridge.js";
import {
  extensionPushDecision,
  heartbeatReloadFrameFor,
  installedExtensionBuild,
  reportedExtensionBuild,
  triggerSyncCapable,
} from "./extension-build.js";

// The slim daemon runtime: browser control, watcher routines (0-token checks), the waiting /
// approvals runtime, the capability registry with its MCP bridge, and site scripts. There is no
// embedded agent, no chat service and no model: `graft setup` and `graft doctor` pass with zero
// API keys, and outside agents drive the browser through the CLI, MCP and browserkit instead.

export interface ProductionRuntime {
  browserControl: BrowserControlService;
  waiting: AttentionRuntime;
  routines: RoutineScheduler;
  triggers: TriggerBridge;
  store: ReturnType<typeof openChatStore>;
  mcpBridge: McpCodeBridge;
  ready: Promise<void>;
  /** Watcher runs and browser cells still running. `graft update` polls this. */
  activity(): ActivityCounts;
  close(): Promise<void>;
}

export function createProductionRuntime(dataDirectory: string): ProductionRuntime {
  const dataRoot = resolve(dataDirectory);
  const store = openChatStore(dataRoot);
  // watcher.history() in browser_code reads this daemon's SQLite time series, for any watcher.
  useWatcherHistory((request, owner) =>
    watcherHistoryCall(
      owner
        ? { ...scopedWatcherSource(store, owner), watcherHistory: store.watcherHistory }
        : store,
      request,
    ),
  );
  try {
    store.watcherHistory.pruneRetention();
  } catch (error) {
    process.stderr.write(
      `Graft watcher history retention: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  const rateLimiter = new OriginRateLimiter({
    path: rateLimitOriginPath(dataRoot),
    log: (line) => process.stderr.write(`[graft-ratelimit] ${line}\n`),
  });
  useOriginRateLimiter(rateLimiter);
  const registry = new CapabilityRegistry(join(dataRoot, "capabilities.json"), store);
  const browserControl = browserControlFor(dataRoot);
  // Load persisted handoff leases before starting routines/triggers so a restart never dispatches
  // background actions onto a tab that remained paused for a human hand-off.
  browserControl.tabHandoffs().setDataDirectory(dataRoot);
  const siteScripts = attachSiteScripts(dataRoot, browserControl);
  // site-to-api and browser-crawl browser calls run through Graft's executor, in the named
  // browser a crawl worker was asked for (or its parent session's), as before.
  installGraftBrowser((chatId, toolCallId, input, signal) =>
    pinInherited(
      browserControl,
      dataRoot,
      chatId,
      browserParentChat(),
      browserNamedFor(chatId),
    ).then(() => browserControl.execute(chatId, toolCallId, input, signal)),
  );
  // mcp.<server>.<tool>(args) inside browser_code reaches the registered MCP servers through
  // this bridge. Only MCP capabilities are listed, never Graft's own browser tools.
  const mcpBridge = new McpCodeBridge(new McpClientManager(registry));
  const routines = new RoutineScheduler(store, browserControl);
  routines.useOriginRateLimiter(rateLimiter);
  routines.onAlert = (_chatId, title, message) => {
    process.stderr.write(`[graft] watcher alert ${title}: ${message}\n`);
  };
  wireWatcherChecks(routines, store.watcherHistory, dataRoot);
  const waiting = installWaiting(dataRoot, browserControl, store);
  installNotificationEvents(dataRoot, routines);
  const triggers = installTriggerBridge(dataRoot, browserControl);
  const ready = runtimeReady(registry, routines, dataRoot, triggers);
  return {
    browserControl,
    waiting,
    routines,
    triggers,
    store,
    mcpBridge,
    ready,
    activity: () => readDaemonActivity(routines, browserControl),
    close: async () => {
      triggers.close();
      waiting.close();
      routines.close();
      siteScripts.close();
      useOriginRateLimiter(undefined);
      rateLimiter.close();
      useWatcherHistory(undefined);
      store.close();
    },
  };
}

function installWaiting(
  dataRoot: string,
  browserControl: BrowserControlService,
  store: ReturnType<typeof openChatStore>,
): AttentionRuntime {
  const notifier = createHandoffNotifier({ directory: dataRoot });
  const attention = installAttention({
    directory: dataRoot,
    host: hostIdentity(),
    browser: browserControl,
    routines: () => store.listRoutines(),
    ownerForChat: (chatId) =>
      watcherSessionOwner(chatId) ??
      store
        .listRoutines(chatId as import("@graft/domain").ChatId)
        .find((routine) => routine.ownerPrincipal)?.ownerPrincipal,
    waitingChats: () => browserControl.waitingChats(),
    notify: async (entry, at) => {
      await notifier.notify(entry, at);
    },
  });
  return {
    ...attention,
    close: () => {
      attention.close();
      notifier.close();
    },
  };
}

/**
 * Every watcher check writes a point in the SQLite time series watcher_history reads, and a
 * passed check is recorded for `graft events` / MCP event subscribers. A history failure must
 * never disturb the check itself, so it is reported and swallowed.
 */
function wireWatcherChecks(
  routines: RoutineScheduler,
  watcherHistory: ReturnType<typeof openChatStore>["watcherHistory"],
  dataRoot: string,
): void {
  routines.onFired = (routine, value) =>
    void recordRoutineEvent(dataRoot, routine, value).catch(() => undefined);
  routines.onCheck = (routine, check) => {
    try {
      watcherHistory.recordCheck(routine.routineId, check, {
        site: routine.sites?.[0] ?? null,
        watcherName: routine.title,
      });
    } catch (error) {
      process.stderr.write(
        `Graft watcher history: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
}

function readDaemonActivity(
  routines: RoutineScheduler,
  browser: BrowserControlService,
): ActivityCounts {
  return {
    // No chats exist in the slim daemon; the fields stay so older CLIs still parse the reply.
    workingChats: 0,
    askingChats: 0,
    routines: routines.busyCount(),
    cells: browser.activeCellCount(),
    abilities: 0,
    handoffs: browser.pendingHandoffs(),
  };
}

async function migrateAbilitiesOnStartup(dataRoot: string): Promise<void> {
  await migrateAllAbilities({ skillsDirectory: join(dataRoot, "site-skills") }).catch(
    () => undefined,
  );
}

async function initializeRuntime(
  registry: CapabilityRegistry,
  routines: RoutineScheduler,
  dataRoot: string,
  triggers: TriggerBridge,
): Promise<void> {
  await migrateGraftSettings(dataRoot);
  await registry.initialize();
  await routines.start();
  // Stored triggers load before the runtime reports ready, so none is missed at startup.
  await triggers.start();
}

function runtimeReady(
  registry: CapabilityRegistry,
  routines: RoutineScheduler,
  dataRoot: string,
  triggers: TriggerBridge,
): Promise<void> {
  return initializeRuntime(registry, routines, dataRoot, triggers).then(() =>
    migrateAbilitiesOnStartup(dataRoot),
  );
}

/**
 * The live trigger bridge: loads and watches triggers.json, syncs the listening kinds to every
 * browser (on connect and on change), and takes the events the extension forwards. A --run hook
 * runs in the trigger's own cell realm, like a routine check, and its tabs close afterwards.
 */
function installTriggerBridge(
  dataRoot: string,
  browserControl: BrowserControlService,
): TriggerBridge {
  // `graft.trigger.sync` is a new-kind frame: an extension from before it existed closes the
  // link with 4003 on sight. Gate every push on the socket's negotiated capability + reported
  // build (extension-build.ts): mismatched sockets get the reload ack they already understand,
  // unknown sockets get nothing yet — never the unknown frame.
  const reloadNotified = new WeakSet<object>();
  const sendGated = (socket: WebSocket, message: Record<string, unknown>): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    void installedExtensionBuild().then((installed) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const decision = extensionPushDecision(
        reportedExtensionBuild(socket),
        installed,
        triggerSyncCapable(socket),
      );
      if (decision === "send") socket.send(JSON.stringify(message));
      else if (decision === "reload" && !reloadNotified.has(socket)) {
        const frame = heartbeatReloadFrameFor(socket);
        if (frame) {
          reloadNotified.add(socket);
          socket.send(JSON.stringify(frame));
        }
      }
    });
  };
  const bridge = new TriggerBridge({
    dataDirectory: dataRoot,
    broadcast: (message) => {
      for (const socket of browserControl.executorSockets()) sendGated(socket, message);
    },
    runCell: (trigger, code, event) => triggerRunCell(browserControl, trigger, code, event),
    isHandoffPaused: (trigger, event) => {
      const owner =
        event.tabId !== undefined ? browserControl.browserForTabId(event.tabId) : undefined;
      const picked = owner ?? browserControl.codeBrowserOf(`trigger:${trigger.id}`);
      return browserControl.isHandoffPaused(picked);
    },
  });
  setTriggerSink((data) => bridge.receive(data));
  browserControl.onBrowserConnected((_browserId, socket) => {
    sendGated(socket, bridge.syncMessage());
  });
  return bridge;
}

async function triggerRunCell(
  browser: BrowserControlService,
  trigger: TriggerRecord,
  code: string,
  event?: TriggerEvent,
): Promise<unknown> {
  const chatId = `trigger:${trigger.id}`;
  // Pin the trigger's own cell realm to one browser before it runs: the browser owning the
  // event's tab when known, else the one unambiguous code client. Unpinned, a second
  // connected browser makes every --run fail AMBIGUOUS_BROWSER (and the failure was
  // swallowed, so the callback simply never fired while --webhook, needing no cell, did).
  const owner = event?.tabId !== undefined ? browser.browserForTabId(event.tabId) : undefined;
  const picked = owner ?? browser.codeBrowserOf(chatId);
  if (browser.isHandoffPaused(picked)) throw new Error(`HANDOFF_PAUSED: ${HANDOFF_PAUSED_DETAIL}`);
  if (picked) browser.pinChat(chatId, picked);
  const host = createGraftHostHandler({
    source: "routine",
    siteMapper: (request) => siteMapperRequest(chatId, request),
  });
  let raw: string;
  try {
    raw = await browser.execute(chatId, `trigger:${randomUUID()}`, {
      codeCell: {
        code,
        timeoutMs: 60_000,
        onCall: async (request: unknown) => {
          const answer = host(request, { source: "routine", scope: chatId });
          if (answer) return answer;
          throw new Error("Workspace calls are unavailable in trigger cells");
        },
        onProgress: () => undefined,
      },
    });
  } finally {
    browser.closeChatTabs(chatId);
  }
  let cell: { value?: unknown; error?: string; detail?: string };
  try {
    cell = JSON.parse(raw) as typeof cell;
  } catch {
    throw new Error("The trigger code returned an unreadable answer.");
  }
  if (cell.error) throw new Error(cell.detail ? `${cell.error}: ${cell.detail}` : cell.error);
  return cell.value;
}

function attachSiteScripts(directory: string, browser: BrowserControlService): SiteScriptService {
  const scripts = new SiteScriptService(directory, browser);
  browser.useSiteScripts(scripts);
  return scripts;
}
