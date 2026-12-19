import { handleExtension, taskAugmentedCall } from "./mcp-extensions.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { EventCaller } from "./mcp-events.js";
import { reply } from "./mcp-reply.js";
import { pinnedBrowser, serverState } from "./mcp-target-context.js";

type Json = Record<string, unknown>;

export interface McpHttpCaller {
  principal: string;
  session: string;
  grantUser?: string;
}

interface WatcherRequest {
  owner: EventCaller;
  grantUser?: string;
}
const watcherRequest = new AsyncLocalStorage<WatcherRequest>();
const LOCAL_WATCHER = { principal: "mcp:local", session: "stdio", allowUnowned: true };

export function watcherContext(): WatcherRequest {
  return watcherRequest.getStore() ?? { owner: LOCAL_WATCHER };
}

export function currentEventCaller(): EventCaller {
  const current = watcherRequest.getStore();
  if (!current) throw new Error("An authenticated event session is required.");
  return current.owner;
}

function needsEventPin(method: string): boolean {
  const state = serverState();
  if (!state.selector || state.scope || state.target || ["mapped", "data"].includes(state.surface))
    return false;
  return method === "events/subscribe" || method === "events/poll";
}

/** Authenticated HTTP identity enters on the transport, never inside JSON-RPC arguments. */
export async function withMcpPrincipal(
  message: Json,
  send: (message: Json) => void,
  caller: McpHttpCaller | undefined,
  run: () => Promise<void>,
): Promise<void> {
  let owner: EventCaller = caller
    ? { principal: caller.principal, session: caller.session }
    : LOCAL_WATCHER;
  if (needsEventPin(String(message.method ?? ""))) {
    try {
      const bound = await pinnedBrowser(undefined);
      if (bound.browserId) owner = { ...owner, browserId: bound.browserId };
    } catch (error) {
      if (message.id !== undefined) send(reply(message.id, undefined, error));
      return;
    }
  }
  return watcherRequest.run(
    { owner, ...(caller?.grantUser ? { grantUser: caller.grantUser } : {}) },
    run,
  );
}

/** events/*, tasks/*, or a tools/call that asked to run as a task. */
export function extensionRequest(method: string, params: Json): Promise<Json> | undefined {
  const { extensions } = serverState();
  if (!extensions) return undefined;
  const { scope, target, surface } = serverState();
  const gated = Boolean(scope || target || surface === "mapped" || surface === "data");
  if (
    (gated && (method.startsWith("events/") || params.name === "graft_watch")) ||
    ((serverState().selector || watcherContext().owner.session !== "stdio") &&
      params.name === "graft_watch")
  )
    return Promise.reject(new Error("Event access is unavailable on this scoped MCP surface."));
  if (method === "tools/call") return taskAugmentedCall(extensions, params);
  return handleExtension(extensions, method, params);
}
