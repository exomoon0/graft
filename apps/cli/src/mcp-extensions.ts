import { graftDataDirectory } from "@graft/location";
import { runWithConfirmation, type ConfirmationCard } from "@graft/protocol";
import { EVENTS_EXTENSION, EventHub, nextEvent, type EventCaller } from "./mcp-events.js";
import { TASKS_EXTENSION, TaskManager, type TaskContext } from "./mcp-tasks.js";
import type { CatalogTool } from "./catalog.js";
import type { GraftClient } from "./client.js";
import type { BrowserDispatch } from "./browser-selection.js";
import { stripIntent } from "./mcp-feedback.js";
import { BrowserTapSource, cellRunner } from "./mcp-tap-browser.js";

// The events/* and tasks/* methods of `graft mcp`, and the task runner behind them.

type Json = Record<string, unknown>;
export type CallTool = (
  name: string,
  args: Json,
  signal: AbortSignal,
  context?: TaskContext,
) => Promise<unknown>;
export const WATCH_TASK = "graft_watch";

export interface McpExtensions {
  events: EventHub;
  tasks: TaskManager;
  close: () => Promise<void>;
}

export function createExtensions(
  notify: (method: string, params: Json) => void,
  callTool: CallTool,
  catalog: () => readonly CatalogTool[],
  /** The daemon behind the live graft/tap streams of the connected browser. */
  graft?: () => Promise<GraftClient>,
  resolveBrowser?: () => Promise<BrowserDispatch>,
  prepareTask?: (name: string) => Promise<unknown>,
  eventCaller?: () => EventCaller,
  canReadWatch?: () => boolean,
): McpExtensions {
  const dataDirectory = graftDataDirectory();
  const pollMs = Number(process.env.GRAFT_EVENTS_POLL_MS ?? 1000);
  const events = new EventHub({
    dataDirectory,
    notify,
    ...(eventCaller ? { caller: eventCaller } : {}),
    pollMs: Number.isFinite(pollMs) && pollMs >= 20 ? pollMs : 1000,
    ...(graft ? { tap: new BrowserTapSource(cellRunner(graft, undefined, resolveBrowser)) } : {}),
  });
  const confirmTimeoutMs = Number(process.env.GRAFT_CONFIRM_TIMEOUT_MS);
  const tasks = new TaskManager({
    dataDirectory,
    ...(canReadWatch ? { canReadWatch } : {}),
    notify,
    run: (name, args, context) =>
      runTask(name, args, context, {
        events,
        callTool,
        catalog,
        ...(prepareTask ? { prepareTask } : {}),
        ...(Number.isFinite(confirmTimeoutMs) && confirmTimeoutMs > 0 ? { confirmTimeoutMs } : {}),
      }),
  });
  return {
    events,
    tasks,
    // Taps disarm through the daemon, so they finish before its socket goes.
    close: async () => {
      tasks.close();
      await events.close();
    },
  };
}

export function extensionCapabilities(): Json {
  return {
    tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
    extensions: { [EVENTS_EXTENSION]: {}, [TASKS_EXTENSION]: {} },
  };
}

/** An events/* or tasks/* request; undefined when the method is neither. */
export function handleExtension(
  extensions: McpExtensions,
  method: string,
  params: Json,
): Promise<Json> | undefined {
  const { events, tasks } = extensions;
  const table: Record<string, () => Json | Promise<Json>> = {
    "events/list": () => events.list(),
    "events/subscribe": () => events.subscribe(params),
    "events/unsubscribe": () => events.unsubscribe(params),
    "events/poll": () => events.poll(params),
    "events/ack": () => events.ack(params),
    "tasks/create": () => tasks.create(params),
    "tasks/get": () => tasks.get(params),
    "tasks/list": () => tasks.list(),
    "tasks/input": () => tasks.input(params),
    "tasks/cancel": () => tasks.cancel(params),
    "tasks/result": () => tasks.result(params),
  };
  const run = table[method];
  return run ? Promise.resolve().then(run) : undefined;
}

/** A task-augmented tools/call (params.task set) becomes a task instead of a result. */
export function taskAugmentedCall(
  extensions: McpExtensions,
  params: Json,
): Promise<Json> | undefined {
  if (!params.task || typeof params.task !== "object") return undefined;
  // `intent` never enters a task: not the confirmation card's payload, not the stored record.
  const args =
    params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? stripIntent(params.arguments as Json).args
      : params.arguments;
  return extensions.tasks.create({
    name: params.name,
    arguments: args,
    task: params.task,
  });
}

interface RunDeps {
  events: EventHub;
  callTool: CallTool;
  catalog: () => readonly CatalogTool[];
  confirmTimeoutMs?: number;
  prepareTask?: (name: string) => Promise<unknown>;
}

async function runTask(name: string, args: Json, context: TaskContext, deps: RunDeps) {
  if (name === WATCH_TASK) {
    const event = await nextEvent(deps.events, args, context.signal);
    if (!event) throw new Error("cancelled");
    return { content: [{ type: "text", text: JSON.stringify(event) }], structuredContent: event };
  }
  await deps.prepareTask?.(name);
  const tool = deps.catalog().find((item) => item.name === name);
  // The cliff edge: an irreversible call waits behind its confirmation card for the agent
  // (or its human) to say yes. Cancel and timeout are fail-closed (USER_CANCELLED, nothing
  // runs); reversible calls get no card. The card shows a masked payload summary, never
  // the raw arguments.
  return runWithConfirmation(
    {
      action: tool?.name ?? name,
      ...(tool ? { target: tool.site, effect: tool.effect } : {}),
      payload: args,
    },
    (card: ConfirmationCard) =>
      context.ask({
        kind: "confirm",
        message: card.message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean" } },
          required: ["confirm"],
        },
      }),
    async () => {
      const result = await deps.callTool(name, args, context.signal, context);
      if (needsSignIn(result)) {
        await context.ask({
          kind: "sign_in",
          message: `Sign in for ${name}, then answer to retry.`,
        });
        return deps.callTool(name, args, context.signal, context);
      }
      return result;
    },
    {
      signal: context.signal,
      ...(deps.confirmTimeoutMs !== undefined ? { timeoutMs: deps.confirmTimeoutMs } : {}),
    },
  );
}

function needsSignIn(result: unknown): boolean {
  const value = result as { isError?: boolean; content?: { text?: string }[] } | undefined;
  if (value?.isError !== true) return false;
  const text = (value.content ?? []).map((part) => part.text ?? "").join(" ");
  return /\b(sign[- ]?in|log[- ]?in|401|unauthori[sz]ed)\b/i.test(text);
}
