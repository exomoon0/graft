import { join, resolve } from "node:path";
import { migrateAllAbilities } from "@browserkit/site-mapper";
import { openChatStore } from "@graft/store";
import { installAttention, type AttentionRuntime } from "./attention-runtime.js";
import { type ActivityCounts } from "./daemon-activity.js";
import { recordRoutineEvent } from "./routine-events.js";
import { installNotificationEvents } from "./web-notifications.js";
import { SiteScriptService } from "./site-script-service.js";
import { browserControlFor } from "./password-saving-sync.js";
import { BrowserControlService } from "./browser-control-service.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { RoutineScheduler } from "./routine-scheduler.js";
import { pinInherited } from "./core-browsers.js";
import { migrateGraftSettings } from "./settings-migration.js";
import { McpClientManager } from "./mcp-client-manager.js";
import { McpCodeBridge } from "./mcp-code-bridge.js";
import { browserNamedFor, browserParentChat, installGraftBrowser } from "./site-browser.js";

// The slim daemon runtime: browser control, watcher routines (0-token checks), the waiting /
// approvals runtime, the capability registry with its MCP bridge, and site scripts. There is no
// embedded agent, no chat service and no model: `graft setup` and `graft doctor` pass with zero
// API keys, and outside agents drive the browser through the CLI, MCP and browserkit instead.

export interface ProductionRuntime {
  browserControl: BrowserControlService;
  waiting: AttentionRuntime;
  routines: RoutineScheduler;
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
  const registry = new CapabilityRegistry(join(dataRoot, "capabilities.json"), store);
  const browserControl = browserControlFor(dataRoot);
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
  routines.onAlert = (_chatId, title, message) => {
    process.stderr.write(`[graft] watcher alert ${title}: ${message}\n`);
  };
  wireWatcherChecks(routines, store.watcherHistory, dataRoot);
  const waiting = installWaiting(dataRoot, browserControl, store);
  installNotificationEvents(dataRoot, routines);
  const ready = runtimeReady(registry, routines, dataRoot);
  return {
    browserControl,
    waiting,
    routines,
    store,
    mcpBridge,
    ready,
    activity: () => readDaemonActivity(routines, browserControl),
    close: async () => {
      waiting.close();
      routines.close();
      siteScripts.close();
      store.close();
    },
  };
}

function installWaiting(
  dataRoot: string,
  browserControl: BrowserControlService,
  store: ReturnType<typeof openChatStore>,
): AttentionRuntime {
  return installAttention({
    directory: dataRoot,
    browser: browserControl,
    routines: () => store.listRoutines(),
    waitingChats: () => browserControl.waitingChats(),
  });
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
): Promise<void> {
  await migrateGraftSettings(dataRoot);
  await registry.initialize();
  await routines.start();
}

function runtimeReady(
  registry: CapabilityRegistry,
  routines: RoutineScheduler,
  dataRoot: string,
): Promise<void> {
  return initializeRuntime(registry, routines, dataRoot).then(() =>
    migrateAbilitiesOnStartup(dataRoot),
  );
}

function attachSiteScripts(directory: string, browser: BrowserControlService): SiteScriptService {
  const scripts = new SiteScriptService(directory, browser);
  browser.useSiteScripts(scripts);
  return scripts;
}
