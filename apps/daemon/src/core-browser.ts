import type { RoutineOwnerScope } from "@graft/domain";
import { randomUUID } from "node:crypto";
import {
  CoreBrowserRunRequestSchema,
  CoreBrowserRunResultSchema,
  browserCodeActionsOf,
  browserCodeTraceFields,
  type BrowserCodeActionTrace,
  type HandoffCheckpoint,
} from "@graft/protocol";
import { join } from "node:path";
import { createGraftHostHandler } from "./host-requests.js";
import { sessionChatId, siteMapperRequest } from "./site-browser.js";
import { cellWorkspaceCall } from "./workspace-call.js";
import { serveMcpCall, type McpBridge } from "./mcp-code-bridge.js";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import { handoffCheckpointsOf, observedPageReadOf } from "./receipt-checkpoints.js";
import { pin } from "./core-browsers.js";

// `graft repl`, and every command that needs the browser, run browser code in the user's Chrome
// through the same executor as browser_code. The CLI gets the cell's own value and output back
// (not the model-facing summary), so it can print exactly what browserkit prints.

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 200_000;

interface Cell {
  value?: unknown;
  output?: string;
  error?: string;
  detail?: string;
  tabId?: number;
  url?: string;
  actions_completed?: boolean;
  /** Allowlisted recorder action metadata from the envelope steps (never values/secrets). */
  actions?: BrowserCodeActionTrace[];
  observedPageRead?: boolean;
  handoffCheckpoints?: HandoffCheckpoint[];
  adBlock?: { enabled: boolean; blocked: number };
}

export function handleBrowserRun(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  directory: string,
  mcpBridge?: McpBridge,
  remoteDevice = false,
): boolean {
  const request = CoreBrowserRunRequestSchema.safeParse(candidate);
  if (!request.success) return rejectInvalid(socket, candidate, request.error.issues);
  const { requestId, session } = request.data;
  const { browserId, browser: selector } = request.data;
  const named = selector ?? browserId;
  const controller = new AbortController();
  // Host MCP calls end with the cell (result, timeout or socket close) even though the cell's own
  // execute signal only follows the daemon/client connection.
  const hostAbort = new AbortController();
  const forwardHostAbort = (): void => hostAbort.abort(controller.signal.reason);
  controller.signal.addEventListener("abort", forwardHostAbort, { once: true });
  const runCell = (chatId: string, code: string, timeoutMs: number): Promise<Cell> =>
    (named ? pin(browser, directory, chatId, named, browserId) : Promise.resolve())
      .then(() =>
        browser.execute(
          chatId,
          `cli-${randomUUID()}`,
          {
            codeCell: {
              code,
              timeoutMs,
              ...(request.data.adBlock !== undefined ? { adBlock: request.data.adBlock } : {}),
              ownerTitle: "Session · " + session,
              space: "window",
              onCall: cliCall(
                chatId,
                join(directory, "workspaces", chatId),
                mcpBridge,
                remoteDevice
                  ? {
                      principal: "mcp:remote:device",
                      ...(browser.browserOf(chatId)
                        ? { browserId: browser.browserOf(chatId) as string }
                        : {}),
                    }
                  : undefined,
                hostAbort.signal,
              ),
              onProgress: () => undefined,
            },
          },
          controller.signal,
        ),
      )
      .then(parseCell);
  const chatId = sessionChatId("external", browserId ? session + "\u0000" + browserId : session);
  if (request.data.tidyOnExit || session === "site-to-api")
    trackChatClient(socket, browser, chatId);
  const done = track(socket, browser, chatId, controller);
  const answer: Promise<Cell> = runCell(
    chatId,
    request.data.code,
    request.data.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  void answer
    .catch((error: unknown): Cell => ({ error: messageOf(error) }))
    .then((cell) => {
      try {
        reply(socket, requestId, cell);
      } catch (error) {
        // A reply the schema refuses must still answer, or the client waits with no output.
        reply(socket, requestId, { error: "INTERNAL", detail: messageOf(error) });
      }
    })
    .catch(() => undefined)
    .finally(() => {
      // The cell is over (finished, timed out or abandoned): cancel any host MCP call still in
      // flight so it cannot complete a write after the caller was told the cell ended.
      hostAbort.abort(new Error("MCP_REQUEST_CANCELLED: the browser cell ended."));
      controller.signal.removeEventListener("abort", forwardHostAbort);
      done();
    });
  return true;
}

type Running = { chatId: string; controller: AbortController };
const running = new WeakMap<WebSocket, Set<Running>>();
/** Live client sockets per session chat: released (tabs closed, claims dropped) at the last one. */
const chatClients = new Map<string, Set<WebSocket>>();

/**
 * The pooled-transport session's claims must not outlive every client that used it.
 * Registrations outlive cells: a worker stopped between calls has nothing in flight to
 * abandon, so the socket's close is the only release signal there is. Scoped to that one
 * session: a user session's jobs and live watchers outlive their cells and must keep their
 * tabs past a client's exit (their in-flight abandon above is unchanged).
 */
function trackChatClient(socket: WebSocket, browser: BrowserControlService, chatId: string): void {
  let clients = chatClients.get(chatId);
  if (!clients) chatClients.set(chatId, (clients = new Set()));
  if (clients.has(socket)) return;
  clients.add(socket);
  socket.once("close", () => {
    if (!chatClients.get(chatId)?.delete(socket)) return;
    if (chatClients.get(chatId)?.size) return;
    chatClients.delete(chatId);
    // No reset here: the session may be rebound by a later client with its realm intact. The
    // in-flight abandon path above keeps its reset (a dead cell's realm goes with it).
    void browser
      .execute(chatId, `cli-release-${randomUUID()}`, { release: true, tidy: true })
      .catch(() => undefined);
  });
}

/**
 * A cell runs only while its client is connected. When `graft repl` is cancelled or its socket
 * drops mid-cell, the cell is cancelled, its realm reset and the session's tabs closed, as a timed-out
 * cell does, instead of driving Chrome for another minute and leaving its tabs open.
 */
function track(
  socket: WebSocket,
  browser: BrowserControlService,
  chatId: string,
  controller: AbortController,
): () => void {
  let cells = running.get(socket);
  if (!cells) {
    const set = new Set<Running>();
    cells = set;
    running.set(socket, set);
    socket.once("close", () => abandon(browser, set));
  }
  const entry = { chatId, controller };
  cells.add(entry);
  return () => void running.get(socket)?.delete(entry);
}

function abandon(browser: BrowserControlService, cells: Set<Running>): void {
  const chats = new Set<string>();
  for (const cell of cells) {
    cell.controller.abort();
    chats.add(cell.chatId);
  }
  cells.clear();
  for (const chatId of chats)
    void browser
      .execute(chatId, `cli-release-${randomUUID()}`, { release: true, reset: true, tidy: true })
      .catch(() => undefined);
}

// A run request the schema refuses still gets an answer naming what was wrong, so the client
// never waits on a frame that was silently dropped.
function rejectInvalid(
  socket: WebSocket,
  candidate: unknown,
  issues: readonly { path: PropertyKey[]; message: string }[],
): boolean {
  const message = candidate as { kind?: unknown; requestId?: unknown } | null;
  if (typeof message !== "object" || message === null || message.kind !== "core.browser.run")
    return false;
  const requestId = message.requestId;
  if (typeof requestId !== "string" || !UUID.test(requestId)) return true;
  const detail = issues
    .map((issue) => `${issue.path.map(String).join(".") || "request"}: ${issue.message}`)
    .join("; ");
  reply(socket, requestId, { error: "INVALID_INPUT", detail });
  return true;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What a CLI cell may ask the daemon for: site notes, abilities, site APIs, learned hints and
// sign-ins, plus workspace files and upload checks rooted in the session's own workspace folder,
// so artifact() and page.upload() work from `graft repl`. There is no daemon model: page.act /
// page.observe / page.extract answer NEEDS_MODEL, as they do in a plain browserkit CLI cell.
export function cliCall(
  chatId: string,
  workspace: string,
  mcpBridge?: McpBridge,
  owner?: RoutineOwnerScope,
  signal?: AbortSignal,
): (call: unknown, callSignal?: AbortSignal) => Promise<unknown> {
  const host = createGraftHostHandler({
    source: "external",
    ...(owner ? { watcherOwner: owner } : {}),
    siteMapper: (request) => siteMapperRequest(chatId, request),
    extra: (request) => cellWorkspaceCall(request, workspace),
  });
  return (call, callSignal) => {
    const scoped =
      callSignal && signal ? AbortSignal.any([signal, callSignal]) : (callSignal ?? signal);
    return (
      mcpCall(call, mcpBridge, scoped) ??
      host(call, { source: "external", scope: chatId }) ??
      Promise.resolve({ error: "UNSUPPORTED" })
    );
  };
}

/** mcp.* calls from a CLI cell, answered by the daemon's MCP bridge when one is connected. */
function mcpCall(
  request: unknown,
  bridge: McpBridge | undefined,
  signal?: AbortSignal,
): Promise<unknown> | undefined {
  const value = (request as { mcp?: Record<string, unknown> } | null)?.mcp;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return serveMcpCall(value, bridge, signal);
}

function parseCell(output: string): Cell {
  try {
    const parsed = JSON.parse(output) as Cell;
    // Trace fields come from the envelope (opened/steps/actions_completed), never the value:
    // the CLI's `graft trace` line can only ever hold tabId, origin+path and the boolean.
    const trace = browserCodeTraceFields(parsed);
    const actions = browserCodeActionsOf(parsed);
    const handoffCheckpoints = handoffCheckpointsOf(parsed);
    return {
      ...(parsed.value !== undefined ? { value: parsed.value } : {}),
      ...(parsed.output ? { output: parsed.output.slice(0, MAX_OUTPUT) } : {}),
      ...(parsed.error ? { error: parsed.error.slice(0, 20_000) } : {}),
      ...(parsed.detail ? { detail: parsed.detail.slice(0, 20_000) } : {}),
      ...(trace.tabId !== undefined ? { tabId: trace.tabId } : {}),
      ...(trace.url ? { url: trace.url } : {}),
      ...(trace.actionsCompleted !== undefined
        ? { actions_completed: trace.actionsCompleted }
        : {}),
      ...(actions.length ? { actions } : {}),
      ...(observedPageReadOf(parsed) ? { observedPageRead: true } : {}),
      ...(handoffCheckpoints.length ? { handoffCheckpoints } : {}),
      ...adBlockField(parsed),
    };
  } catch {
    return { error: "The browser returned an unreadable answer." };
  }
}

function adBlockField(parsed: Cell): { adBlock?: NonNullable<Cell["adBlock"]> } {
  return parsed.adBlock ? { adBlock: parsed.adBlock } : {};
}

function reply(socket: WebSocket, requestId: string, cell: Cell): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify(
      CoreBrowserRunResultSchema.parse({ kind: "core.browser.result", requestId, ...cell }),
    ),
  );
}

export function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 20_000);
}
