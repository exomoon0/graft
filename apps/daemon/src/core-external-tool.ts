import { CoreToolRequestSchema } from "@graft/protocol";
import { WebSocket } from "ws";
import type { ChatId } from "@graft/domain";
import type { BrowserControlService } from "./browser-control-service.js";
import type { CoreDeps } from "./core-transport.js";
import { pin } from "./core-browsers.js";
import { sessionChatId } from "./site-browser.js";
import { callExternalTool, externalToolDefinitions } from "./external-tools.js";
import {
  EXTERNAL_ROUTINE_TOOL,
  createRoutineScopeChat,
  runExternalRoutine,
  watcherOwner,
} from "./routine-tool.js";

/** External tool calls still running, by request id, so a core.tool.cancel can stop one. */
const runningTools = new Map<string, AbortController>();

interface RunningTool {
  requestId: string;
  controller: AbortController;
}

/** A socket's running tools, aborted when it closes: a gone client must not keep driving Chrome. */
const toolsBySocket = new WeakMap<WebSocket, Set<RunningTool>>();

function trackTool(socket: WebSocket, requestId: string, controller: AbortController): () => void {
  let running = toolsBySocket.get(socket);
  if (!running) {
    const set = new Set<RunningTool>();
    running = set;
    toolsBySocket.set(socket, set);
    socket.once("close", () => {
      for (const tool of set) tool.controller.abort();
      set.clear();
    });
  }
  const entry = { requestId, controller };
  running.add(entry);
  runningTools.set(requestId, controller);
  return () => {
    running?.delete(entry);
    runningTools.delete(requestId);
  };
}

/**
 * The outside tools for agents beyond Graft: the slim browser tools (browser_code, browser_tabs,
 * browser_context, crawl, site_mapper) and the watcher routine tool, listed or called in a named
 * session. There are no chat tools to list any more.
 */
export function handleToolRequest(
  socket: WebSocket,
  candidate: unknown,
  deps: CoreDeps,
  directory: string,
  pinSession: (session: string, browser: string, expectedId?: string) => Promise<void>,
  remoteDevice = false,
): boolean {
  const request = CoreToolRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId } = request.data;
  const send = (body: Record<string, unknown>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ kind: "core.tool.result", requestId, ...body }));
  };
  if (request.data.kind !== "core.tool.call") {
    handleControlRequest(request.data, send);
    return true;
  }
  const {
    tool,
    session,
    browser,
    browserId,
    watcherPrincipal,
    arguments: input,
    adBlock,
  } = request.data;
  if (refuseDuplicateTool(send, requestId)) return true;
  const selector = browser ?? browserId;
  const principal = remoteDevice ? "mcp:remote:device" : watcherPrincipal;
  const callerSession =
    principal && principal !== "mcp:local" ? principal + "\u0000" + session : session;
  const scopedSession = browserId ? callerSession + "\u0000" + browserId : callerSession;
  const controller = new AbortController();
  const done = trackTool(socket, requestId, controller);
  (selector ? pinSession(scopedSession, selector, browserId) : Promise.resolve())
    .then(() => {
      if (controller.signal.aborted)
        throw new Error("MCP_REQUEST_CANCELLED: the tool call was cancelled before it started.");
      return callTool(
        deps,
        directory,
        tool,
        scopedSession,
        input,
        controller.signal,
        watcherOwner(
          session,
          principal,
          browserId ??
            (selector
              ? deps.browserControl.browserOf(sessionChatId("external", scopedSession))
              : undefined),
        ),
        adBlock,
      );
    })
    .finally(done)
    .then(
      (result) => send(result),
      (error: unknown) =>
        send({
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        }),
    );
  return true;
}

function handleControlRequest(
  data: { kind: "core.tool.list" | "core.tool.cancel"; requestId: string },
  send: (body: Record<string, unknown>) => void,
): void {
  if (data.kind === "core.tool.list") {
    send({ tools: [...externalToolDefinitions(), EXTERNAL_ROUTINE_TOOL] });
    return;
  }
  runningTools.get(data.requestId)?.abort();
}

function refuseDuplicateTool(
  send: (body: Record<string, unknown>) => void,
  requestId: string,
): boolean {
  if (!runningTools.has(requestId)) return false;
  // A reused in-flight id must never start a second copy of a tool call (duplicate writes).
  send({
    content: [
      {
        type: "text",
        text: "MCP_DUPLICATE_REQUEST: this request id is already running; the second call was not started.",
      },
    ],
    isError: true,
  });
  return true;
}

async function callTool(
  deps: CoreDeps,
  directory: string,
  tool: string,
  session: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
  owner: ReturnType<typeof watcherOwner>,
  adBlock?: boolean,
): Promise<{ content: unknown[]; isError: boolean }> {
  if (tool === EXTERNAL_ROUTINE_TOOL.name) {
    const value = await runExternalRoutine({
      store: deps.store,
      ...(deps.routines ? { scheduler: deps.routines } : {}),
      createChat: async (title, origin) =>
        createRoutineScopeChat(deps.store, directory, title, origin),
      getChat: (chatId) => deps.store.getChat(chatId),
      resolveBrowser: (name, chatId) =>
        resolveNamedBrowser(deps.browserControl, directory, name, chatId),
      session,
      owner,
      args: input,
    });
    return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }], isError: false };
  }
  return callExternalTool(
    {
      browser: deps.browserControl,
      dataDirectory: directory,
      watcherOwner: owner,
      ...(deps.mcpBridge ? { mcpBridge: deps.mcpBridge } : {}),
    },
    tool,
    session,
    input,
    signal,
    adBlock,
  );
}

async function resolveNamedBrowser(
  browser: BrowserControlService,
  directory: string,
  name: string,
  chatId: ChatId,
): Promise<string> {
  await pin(browser, directory, chatId, name);
  const id = browser.browserOf(chatId);
  if (!id) throw new Error(`No connected browser is named ${name}.`);
  return id;
}
