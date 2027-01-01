import { browserAccess } from "./browser-access.js";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import {
  browserTapAllowed,
  listConnectedBrowsers,
  mappedDeps,
  pinnedBrowser,
  serverContext,
  serverState,
  type ServerState,
} from "./mcp-target-context.js";
import {
  authorizeCatalogTool,
  dispatchCatalogTool,
  listableCatalogTools,
} from "./mcp-authorization.js";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { GraftClient, dataDirectory, type CoreConnectionOptions } from "./client.js";
import { resolveCliTarget } from "./remotes.js";
import {
  browserActionCode,
  browserActionDescription,
  browserActionSchema,
} from "@browserkit/tools/action";
import {
  MCP_PROTOCOLS,
  buildExecutionReceipt,
  chooseMcpSession,
  isModernMcp,
  unwrapContentBoundary,
  mcpDiscoverResult,
  mcpListResult,
  mcpResult,
  mcpSessionFromMeta,
} from "@graft/protocol";
import { CATALOG_SEARCH_TOOL, catalogMcpTool, type CatalogTool } from "./catalog.js";
import {
  bindCatalog,
  catalogReady,
  catalogTools,
  refreshCatalog,
  refreshCatalogIfStale,
  watchCatalog,
} from "./mcp-catalog.js";
import { createExtensions, extensionCapabilities } from "./mcp-extensions.js";
import {
  currentEventCaller,
  extensionRequest,
  watcherContext,
  withMcpPrincipal,
  type McpHttpCaller,
} from "./mcp-principals.js";
import type { TaskContext } from "./mcp-tasks.js";
import { CODE_SURFACE_NAMES, LEGACY_SURFACE_NAMES } from "./mcp-code-mode.js";
import { codeSurfaceCall } from "./mcp-code-tools.js";
import { FIXED_SURFACES, memoryCall, memoryGrantScope } from "./mcp-memory.js";
import { mappedReadCall, mappedReadTools } from "./mcp-mapped.js";
import type { McpSurface } from "./mcp-registry.js";
import { resolveExplicitBrowser, type ResolvedBrowser } from "./browser-selection.js";
import { SEND_FEEDBACK_TOOL, intentTools, sendFeedbackCall, stripIntent } from "./mcp-feedback.js";
import { RESOURCES, resourceRequest, watchSkills } from "./mcp-resources.js";
import { reply, runToolSafely, text } from "./mcp-reply.js";
import { assessRemoteReadiness } from "./remote-readiness.js";
import { GRAFT_REMOTE_CARRYOVER_TOOL, remoteCarryoverCall } from "./mcp-carryover.js";
import { GRAFT_PATCH_EXPORT_TOOL, patchExportCall } from "./mcp-patch-export.js";
import { GRAFT_CONNECTIONS_TOOL, runScopedConnectionsQuery } from "./mcp-connections.js";
import { projectTimeline } from "./execution-timeline.js";
import { GRAFT_REQUESTS_TOOL, graftRequestsCall } from "./mcp-requests.js";
import { receiptPartsOf, receiptStatusOf } from "./receipt-util.js";
import { loadSiteScope } from "./mcp-site.js";

// The Graft MCP server (stdio and HTTP): daemon-backed tools, watchers, catalog, and data.
type Json = Record<string, unknown>;
const tools = [
  {
    name: "graft_routine",
    description:
      "Create, list, pause, resume, run, delete or read the history of a Graft watcher. Its check runs on schedule with no model; when it passes, Graft alerts the user and POSTs the webhook if set. Watcher actions are scoped to the authenticated owner and selected profile. history reads SQLite time-series entries by watcher name or id: timestamp, outcome (fired/unmet/failed), extracted values, summary/diff; secrets are redacted and retention is bounded.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "list", "get", "pause", "resume", "delete", "run", "failing", "history"],
        },
        routineId: { type: "string", maxLength: 100 },
        wait: { type: "boolean", description: "Return the requested run’s check result." },
        name: {
          type: "string",
          maxLength: 200,
          description: "Watcher name or routine id, for history.",
        },
        chatId: { type: "string", maxLength: 100 },
        title: { type: "string", maxLength: 120 },
        instruction: { type: "string", maxLength: 20000 },
        schedule: {
          description: 'A schedule object, or text such as "every 15 minutes".',
          anyOf: [{ type: "string", maxLength: 200 }, { type: "object" }],
        },
        check: { type: "string", maxLength: 20000 },
        sites: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 10 },
        webhook: { type: "string", maxLength: 2000 },
        webhookSecret: { type: "string", maxLength: 200 },
        webhookOnly: { type: "boolean" },
        browser: { type: "string", maxLength: 80 },
        effect: { type: "string", enum: ["read", "write", "irreversible"] },
        since: {
          anyOf: [{ type: "string", maxLength: 40 }, { type: "number" }],
          description: "History lower bound (inclusive): ISO time or epoch milliseconds.",
        },
        until: {
          anyOf: [{ type: "string", maxLength: 40 }, { type: "number" }],
          description: "History upper bound (exclusive): ISO time or epoch milliseconds.",
        },
        field: { type: "string", maxLength: 100, description: "History: one extracted field." },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        lastN: { type: "integer", minimum: 1, maximum: 1000 },
        bucketMs: { type: "integer", minimum: 1 },
        raw: { type: "boolean", description: "History: raw points instead of grouped entries." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  CATALOG_SEARCH_TOOL,
  {
    name: "browser_action",
    description: browserActionDescription,
    inputSchema: browserActionSchema,
  },
  SEND_FEEDBACK_TOOL,
  GRAFT_REQUESTS_TOOL,
  {
    name: "graft_status",
    description:
      "Check browser access and Allow User Scripts before running browser code or JS Boosts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "graft_timeline",
    description:
      "Unified execution timeline: recent executions with their kind, status, event count and summary, projected from CLI cell runs, watcher/handoff events and remote task journals. Pass executionId for one execution's full event list.",
    inputSchema: {
      type: "object",
      properties: {
        executionId: { type: "string", maxLength: 200 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "graft_remote_readiness",
    description:
      "Check truthful destination readiness for moving one task to a named remote host and authorized profile for an explicit site and account. Returns READY_REMOTE_PROFILE, READY_DELEGATED_AUTH, NEEDS_ONE_TIME_REMOTE_SIGNIN, BLOCKED_OFFLINE_HOST or UNSUPPORTED_CARRYOVER with an actionable next step. Never copies cookies/tokens/storage and never switches profiles.",
    inputSchema: {
      type: "object",
      properties: {
        remote: { type: "string", minLength: 1, maxLength: 64 },
        site: { type: "string", minLength: 1, maxLength: 253 },
        account: { type: "string", minLength: 1, maxLength: 200 },
        profile: { type: "string", maxLength: 80 },
      },
      required: ["remote", "site", "account"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  GRAFT_REMOTE_CARRYOVER_TOOL,
  GRAFT_PATCH_EXPORT_TOOL,
  GRAFT_CONNECTIONS_TOOL,
];

const CHAT_TOOLS = new Set([
  "browser_code",
  "browser_tabs",
  "browser_context",
  "browser_identity",
  "browser_handoff",
  "crawl",
  "site_mapper",
  "browser_action",
]);

/** The browser tools, described by the daemon itself; none while Graft is not running. */
async function chatTools(graft: () => Promise<GraftClient>): Promise<unknown[]> {
  try {
    const reply = await (await graft()).tool({ kind: "core.tool.list" }, 10_000);
    return Array.isArray(reply.tools) ? reply.tools : [];
  } catch {
    return [];
  }
}

async function callChatTool(
  client: GraftClient,
  name: string,
  args: Json = {},
  defaultSession = "mcp",
  signal?: AbortSignal,
): Promise<unknown> {
  const { session, browser: argBrowser, ...rest } = args;
  // An explicit session argument always wins; the caller's _meta session is the default so
  // parallel subagents of one client do not share a REPL.
  const chosen = chooseMcpSession(session, defaultSession);
  const requestedBrowser =
    typeof argBrowser === "string" && argBrowser.trim() ? argBrowser.trim() : undefined;
  const browser = await pinnedBrowser(requestedBrowser);
  // One discrete action is one browser_code cell; the tool lists and the semantics are shared.
  if (name === "browser_action")
    return callBrowserAction(client, rest, chosen, browser.browser, defaultSession, signal);
  const reply = await client.tool(
    {
      kind: "core.tool.call",
      tool: name,
      session: chosen,
      arguments: rest,
      watcherPrincipal: watcherContext().owner.principal,
      ...browser,
      ...(adBlockOptedOutByEnv(adBlockEnvValue()) ? { adBlock: false } : {}),
    },
    undefined,
    signal,
  );
  const isError = reply.isError === true;
  return {
    content: reply.content,
    isError,
    executionReceipt: chatToolReceipt(name, reply, isError),
  };
}

function replyText(reply: Json): string {
  const content = Array.isArray(reply.content) ? reply.content : [];
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part ? String(part.text ?? "") : "",
    )
    .join("");
}

function parseMaybeJson(text: string): unknown {
  const trimmed = text.trim();
  const unwrapped = unwrapContentBoundary(trimmed)?.text ?? trimmed;
  try {
    return JSON.parse(unwrapped);
  } catch {
    return undefined;
  }
}

/** Explicit Verified / Failed / Outcome unknown receipt for an MCP browser tool result. */
function chatToolReceipt(name: string, reply: Json, isError: boolean): Json {
  const text = replyText(reply);
  const parts = receiptPartsOf(parseMaybeJson(text));
  const status = receiptStatusOf(parts, !isError, isError && text ? text : undefined);
  return buildExecutionReceipt({
    executionId: randomUUID(),
    operation: name === "browser_action" ? "browser.action" : name,
    surface: "mcp",
    guarantee: name === "browser_action" ? "checked_receipt" : "structured_outcome",
    status,
    ok: !isError,
    ...(isError && text ? { error: text } : {}),
    ...(parts.actionReceipt ? { actionReceipt: parts.actionReceipt } : {}),
  });
}

async function callBrowserAction(
  client: GraftClient,
  rest: Json,
  chosen: string | undefined,
  browser: string | undefined,
  defaultSession: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const result = (await callChatTool(
    client,
    "browser_code",
    {
      ...(chosen ? { session: chosen } : {}),
      code: browserActionCode(rest as never),
      ...(browser ? { browser } : {}),
      ...(typeof rest.timeoutMs === "number" ? { timeoutMs: rest.timeoutMs } : {}),
    },
    defaultSession,
    signal,
  )) as Record<string, unknown>;
  const receipt = result?.executionReceipt as Record<string, unknown> | undefined;
  if (!receipt) return result;
  return {
    ...result,
    executionReceipt: {
      ...receipt,
      operation: "browser.action",
      guarantee: "checked_receipt",
    },
  };
}

interface McpConnection {
  modern: boolean;
}
/** `code` (default): browser_code and catalog_search. `legacy` (alias five): older three tools.
 * `full` (alias all): every browser tool and one per mapped operation too. `data` (alias memory):
 * read-only browser data / history. `mapped`: only the mapped read operations granted to this
 * server's trusted principal. */
export type { McpSurface };
type Send = (message: Json) => void;
const stdoutSend: Send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
/** Where notifications and our own requests go: stdout, or the HTTP event streams. */
interface McpDeps {
  graft: () => Promise<GraftClient>;
  pending: Map<string, AbortController>;
  conn: McpConnection;
}

function mcpParams(message: Json): Json {
  return message.params && typeof message.params === "object" && !Array.isArray(message.params)
    ? (message.params as Json)
    : {};
}

/** Learn the caller's identity from a 2026-07-28 request, or fall back to the older handshake. */
function learnConnection(params: Json, method: string, conn: McpConnection): void {
  if (isModernMcp(method, params)) conn.modern = true;
  if (method === "initialize") conn.modern = false;
}

function cancelMcpCall(message: Json, params: Json, pending: Map<string, AbortController>): void {
  // Notifications need no answer. A 2026-07-28 cancel stops the in-flight call; its answer is
  // dropped, so a cancelled write is never replayed.
  if (message.method === "notifications/cancelled" && params.requestId !== undefined) {
    const id = String(params.requestId);
    pending.get(id)?.abort();
  }
}

/** A tool call runs without blocking the read loop, so a cancel can arrive while it is in flight. */
async function answerCall(
  message: Json,
  id: unknown,
  deps: McpDeps,
  modern: boolean,
  session: string | undefined,
  send: Send,
): Promise<void> {
  const controller = new AbortController();
  const key = String(id);
  deps.pending.set(key, controller);
  try {
    const result = await handle(message, deps.graft, modern, session, controller.signal);
    if (!controller.signal.aborted) send(reply(id, mcpResult(result as Json, modern)));
  } catch (error) {
    if (!controller.signal.aborted)
      send(reply(id, undefined, error instanceof Error ? error.message : String(error)));
  } finally {
    if (deps.pending.get(key) === controller) deps.pending.delete(key);
  }
}

async function answerRequest(
  message: Json,
  id: unknown,
  deps: McpDeps,
  modern: boolean,
  session: string | undefined,
  send: Send,
): Promise<void> {
  try {
    const result = await handle(message, deps.graft, modern, session);
    send(reply(id, mcpResult(result as Json, modern)));
  } catch (error) {
    send(reply(id, undefined, error));
  }
}

export interface McpServerOptions {
  surface?: McpSurface;
  /** Grant-store data dir for the mapped-read surface (default: GRAFT_DATA_DIR / the app dir). */
  dataDir?: string | undefined;
  /** Remote daemon target: a name from `graft remote add` or a `ws://` / `wss://` URL. */
  host?: string | undefined;
  /** Token override for a remote daemon; never logged. Default: the remote's token/env. */
  token?: string | undefined;
  /** Authorized Chrome profile to route every browser step to (name or client id). */
  browser?: string | undefined;
  /** One mapped site only: its mapped operations and abilities as short, typed MCP tools. */
  site?: string | undefined;
}

/** A started server: feed it client messages, then close it. Used by stdio and HTTP alike. */
export interface McpSession {
  /** One client message; `send` gets its reply (none for a notification). */
  receive(message: Json, send: Send, caller?: McpHttpCaller): Promise<void>;
  close(): Promise<void>;
}

export async function runMcpServer(site?: string, options: McpServerOptions = {}): Promise<void> {
  // One mapped site as its own MCP server: its operations and abilities as short, typed tools.
  const server = await startMcpServer({ ...options, ...(site ? { site } : {}) }, stdoutSend);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
    } catch {
      stdoutSend({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    await server.receive(message, stdoutSend);
  }
  await server.close();
}

/** Starts the shared server state; `notify` carries notifications to the client. */
export async function startMcpServer(options: McpServerOptions, notify: Send): Promise<McpSession> {
  const scope = options.site ? await loadSiteScope(options.site) : undefined;
  const surface = options.surface ?? "code";
  const resolved = await resolveCliTarget(
    {
      host: options.host,
      browser: options.browser ?? (surface === "mapped" ? process.env.GRAFT_BROWSER : undefined),
    },
    { token: options.token, dataDir: options.dataDir },
  );
  const target = resolved.target;
  const connection: Readonly<CoreConnectionOptions> = Object.freeze(
    target ? { endpoint: target.endpoint, token: target.token, invite: target.invite } : {},
  );
  let clientPromise: Promise<GraftClient> | undefined;
  let bound: Promise<ResolvedBrowser> | undefined;
  const state: ServerState = {
    scope,
    surface,
    connection,
    target,
    dataDir: options.dataDir,
    selector: resolved.browser,
    graft: () =>
      (clientPromise ??= GraftClient.connect(connection).catch((error) => {
        clientPromise = undefined;
        throw error;
      })),
    bindBrowser: () =>
      (bound ??= listConnectedBrowsers()
        .then((connected) =>
          Object.freeze(
            resolveExplicitBrowser({
              requested: resolved.browser,
              connected,
              requireExplicit: Boolean(target),
              context: "this MCP server",
            }),
          ),
        )
        .catch((error) => {
          bound = undefined;
          throw error;
        })),
  };
  if (!scope) bindCatalog(() => surface, notify);
  const stopCatalog = scope ? () => undefined : watchCatalog();
  if (!scope) void catalogReady();
  const stopSkills = watchSkills(notify, undefined, scope?.site);
  const deps: McpDeps = {
    graft: state.graft,
    pending: new Map<string, AbortController>(),
    conn: { modern: false },
  };
  state.extensions = createExtensions(
    (method, params) => notify({ jsonrpc: "2.0", method, params }),
    (name, args, signal, context) =>
      serverContext.run(state, () =>
        callToolResult({ name, arguments: args }, deps.graft, undefined, signal, context),
      ),
    () => (scope ? scope.tools : catalogTools()),
    browserTapAllowed(state) ? deps.graft : undefined,
    () => serverContext.run(state, () => pinnedBrowser(undefined)),
    (name) =>
      serverContext.run(state, async () => {
        if (scope && !scope.tools.some((tool) => tool.name === name)) return;
        await pinnedBrowser(undefined);
      }),
    currentEventCaller,
    () =>
      !state.scope &&
      !state.target &&
      !state.selector &&
      watcherContext().owner.session === "stdio",
  );
  return {
    receive: (message, send, caller) =>
      serverContext.run(state, () =>
        withMcpPrincipal(message, send, caller, () => processMcpMessage(message, deps, send)),
      ),
    close: async () => {
      stopCatalog();
      stopSkills();
      await state.extensions?.close().catch(() => undefined);
      for (const controller of deps.pending.values()) controller.abort();
      await clientPromise?.then((client) => client.close()).catch(() => undefined);
    },
  };
}

/** One client message: a request or a notification. */
async function processMcpMessage(message: Json, deps: McpDeps, send: Send): Promise<void> {
  const params = mcpParams(message);
  if (message.id === undefined) {
    cancelMcpCall(message, params, deps.pending);
    return;
  }
  const method = String(message.method ?? "");
  learnConnection(params, method, deps.conn);
  const modern = deps.conn.modern;
  const session = mcpSessionFromMeta(params);
  if (method === "tools/call" || method === "tasks/result")
    void answerCall(message, message.id, deps, modern, session, send);
  else await answerRequest(message, message.id, deps, modern, session, send);
}

function serverName(): string {
  const siteScope = serverState().scope;
  return siteScope ? `graft site ${siteScope.site}` : "graft";
}

function initializeResult(params: Json): Json {
  const asked = params.protocolVersion;
  const version = MCP_PROTOCOLS.find((candidate) => candidate === asked) ?? MCP_PROTOCOLS[0];
  return {
    protocolVersion: version,
    capabilities: {
      tools: { listChanged: !serverState().scope },
      ...RESOURCES,
      ...extensionCapabilities(),
    },
    serverInfo: { name: serverName(), version: "0.1.0" },
  };
}

function codeCall(
  params: { name: string; arguments?: Json },
  graft: () => Promise<GraftClient>,
  session: string | undefined,
  signal: AbortSignal | undefined,
  context: TaskContext | undefined,
  intent?: string,
): Promise<unknown> {
  return codeSurfaceCall(params.name, params.arguments ?? {}, {
    graft,
    catalog: catalogTools,
    catalogReady,
    callCatalog: (name, args) => dispatchCatalogTool(serverState(), name, args, catalogTools()),
    session: session ?? "mcp",
    callChat: async (name, args, cellSignal) =>
      callChatTool(await graft(), name, args, session, cellSignal),
    ...(signal ? { signal } : {}),
    ...(context ? { context } : {}),
    ...(intent ? { intent } : {}),
  });
}

/**
 * A synchronous call has no channel to ask on, so it must never silently run an
 * irreversible catalog tool: refuse it and point at the task-augmented form, which is
 * the one that shows the confirmation card. Task calls arrive here with a context only
 * after the card was confirmed, so they pass straight through.
 */
async function refuseIrreversibleSyncCall(
  name: string,
  context: TaskContext | undefined,
  catalog: readonly CatalogTool[] = catalogTools(),
): Promise<void> {
  if (context) return;
  const tool = catalog.find((item) => item.name === name);
  if (tool?.effect === "irreversible")
    throw new Error(
      `CONFIRMATION_REQUIRED: ${name} is irreversible and was not run without ` +
        `confirmation. Re-issue it as a task-augmented call (params.task) so it can be ` +
        `confirmed first.`,
    );
}

async function fixedSurfaceCall(
  clean: { name: string; arguments?: Json },
  graft: () => Promise<GraftClient>,
  session: string | undefined,
  signal: AbortSignal | undefined,
  context: TaskContext | undefined,
  intent: string | undefined,
): Promise<unknown> {
  const args = clean.arguments ?? {};
  const { surface } = serverState();
  if (surface === "mapped") return mappedReadCall(clean.name, args, mappedDeps());
  if (surface === "data")
    return memoryCall(
      clean.name,
      args,
      async (code) => callChatTool(await graft(), "browser_code", { code }, "mcp-memory", signal),
      memoryGrantScope(watcherContext().grantUser, serverState().dataDir),
    );
  if (surface === "code" && CODE_SURFACE_NAMES.has(clean.name))
    return codeCall(clean, graft, session, signal, context, intent);
  if (surface === "legacy" && LEGACY_SURFACE_NAMES.has(clean.name))
    return codeCall(clean, graft, session, signal, context, intent);
  return undefined;
}

async function siteScopeCall(
  name: string,
  args: Json,
  scope: NonNullable<ServerState["scope"]>,
  context?: TaskContext,
): Promise<unknown> {
  const state = serverState();
  const tool = scope.tools.find((candidate) => candidate.name === name);
  const authorization = await authorizeCatalogTool(state, tool);
  if (!authorization.granted)
    return runToolSafely(async () => {
      throw new Error(
        tool
          ? (authorization.reason ?? `PERMISSION_NEEDED: ${name} is not authorized`)
          : `Unknown tool ${name}: this server serves only ${scope.site}'s mapped operations and abilities.`,
      );
    }, text);
  await refuseIrreversibleSyncCall(name, context, scope.tools);
  return dispatchCatalogTool(state, name, args, scope.tools);
}

async function callToolResult(
  params: { name: string; arguments?: Json },
  graft: () => Promise<GraftClient>,
  session: string | undefined,
  signal: AbortSignal | undefined,
  context?: TaskContext,
): Promise<unknown> {
  // Both transports share this dispatch: `intent` is truncated and removed here, so it never
  // reaches the browser, a site, the daemon or a card. Only send_feedback may record it.
  const { args, intent } = stripIntent(params.arguments ?? {});
  const clean = { ...params, arguments: args };
  const { scope: siteScope, surface } = serverState();
  if (siteScope) return siteScopeCall(params.name, args, siteScope, context);
  const fixed = await fixedSurfaceCall(clean, graft, session, signal, context, intent);
  if (fixed !== undefined) return fixed;
  if (params.name === "send_feedback" && surface === "full") return sendFeedbackCall(args, intent);
  if (params.name === "catalog_search" || params.name.startsWith("site__")) {
    await refreshCatalogIfStale();
    await refuseIrreversibleSyncCall(params.name, context);
    return dispatchCatalogTool(serverState(), params.name, args, catalogTools());
  }
  if (CHAT_TOOLS.has(params.name))
    return callChatTool(await graft(), params.name, args, session, signal);
  return runToolSafely(
    async () => text(await callTool(params.name, args, graft, session, signal)),
    text,
  );
}

async function listToolsResult(graft: () => Promise<GraftClient>, modern: boolean): Promise<Json> {
  const { scope: siteScope, surface } = serverState();
  // Every listed tool gains the optional `intent` property at this one listing point (both
  // transports); the source definitions stay untouched (catalog fingerprints hash them).
  if (siteScope)
    return mcpListResult(
      {
        tools: intentTools(
          (await listableCatalogTools(serverState(), siteScope.tools)).map(catalogMcpTool),
        ),
      },
      modern,
    );
  if (surface === "mapped")
    return mcpListResult({ tools: intentTools(await mappedReadTools(mappedDeps())) }, modern);
  if (surface !== "full")
    return mcpListResult(
      { tools: intentTools(FIXED_SURFACES[surface as keyof typeof FIXED_SURFACES]) },
      modern,
    );
  const listed = await refreshCatalog(false);
  const catalogListed = await listableCatalogTools(serverState(), listed);
  const every = [...tools, ...catalogListed.map(catalogMcpTool), ...(await chatTools(graft))];
  return mcpListResult({ tools: intentTools(every) }, modern);
}

async function handle(
  message: Json,
  graft: () => Promise<GraftClient>,
  modern = false,
  session?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const method = String(message.method ?? "");
  if (method === "initialize") return initializeResult(mcpParams(message));
  if (method === "server/discover")
    return mcpDiscoverResult({ name: serverName(), version: "0.1.0" });
  if (method === "tools/list") return listToolsResult(graft, modern);
  const resource = resourceRequest(method, mcpParams(message), modern, serverState().scope?.site);
  if (resource) return resource;
  if (method === "ping") return mcpResult({}, modern);
  const extended = extensionRequest(method, mcpParams(message));
  if (extended) return extended;
  if (method !== "tools/call")
    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  return callToolResult(
    message.params as { name: string; arguments?: Json },
    graft,
    session,
    signal,
  );
}

async function remoteReadinessCall(args: Json): Promise<unknown> {
  const remote = typeof args.remote === "string" ? args.remote.trim() : "";
  const site = typeof args.site === "string" ? args.site : "";
  const account = typeof args.account === "string" ? args.account : "";
  const profile =
    typeof args.profile === "string" && args.profile.trim() ? args.profile.trim() : undefined;
  if (!remote || !site || !account)
    throw new Error("graft_remote_readiness needs {remote, site, account}.");
  return assessRemoteReadiness({
    name: remote,
    site,
    account,
    ...(profile ? { profile } : {}),
  });
}

async function timelineCall(args: Json): Promise<unknown> {
  const executionId =
    typeof args.executionId === "string" && args.executionId.trim()
      ? args.executionId.trim()
      : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  return projectTimeline({
    dataDir: dataDirectory(),
    ...(executionId ? { executionId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
}

async function callTool(
  name: string,
  args: Json,
  graft: () => Promise<GraftClient>,
  defaultSession?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (name === "graft_status") {
    const health = await graft()
      .then((client) => client.health())
      .catch(() => undefined);
    return { browserAccess: browserAccess(health), userScripts: health?.userScripts ?? null };
  }
  if (name === "graft_timeline") return timelineCall(args);
  if (name === "graft_remote_readiness") return remoteReadinessCall(args);
  if (name === "graft_remote_carryover") return remoteCarryoverCall(args);
  if (name === "graft_patch_export") return patchExportCall(args, graft, defaultSession, signal);
  if (name === "graft_connections") return runScopedConnectionsQuery(args);
  if (name === "graft_requests") return graftRequestsCall(args, graft);
  if (name === "graft_routine")
    return toolValue(await graft(), "routine", args, "routine", defaultSession, signal);
  throw new Error("Unknown tool " + name);
}

async function toolValue(
  client: GraftClient,
  tool: string,
  args: Json,
  label: string,
  defaultSession = "mcp",
  signal?: AbortSignal,
): Promise<unknown> {
  const requestedBrowser =
    typeof args.browser === "string" && args.browser.trim() ? args.browser.trim() : undefined;
  const browser = await pinnedBrowser(requestedBrowser);
  const reply = await client.tool(
    {
      kind: "core.tool.call",
      tool,
      session: chooseMcpSession(args.session, defaultSession),
      arguments: args,
      watcherPrincipal: watcherContext().owner.principal,
      ...browser,
      ...(adBlockOptedOutByEnv(adBlockEnvValue()) ? { adBlock: false } : {}),
    },
    undefined,
    signal,
  );
  const output = ((reply.content as { text?: string }[] | undefined) ?? [])
    .map((part) => part.text ?? "")
    .join("");
  if (reply.isError === true) throw new Error(output || `The ${label} command failed.`);
  return JSON.parse(output || "null") as unknown;
}
