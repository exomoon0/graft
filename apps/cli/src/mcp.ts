import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { GraftClient, dataDirectory, type CoreConnectionOptions } from "./client.js";
import { resolveCliTarget, resolveRemoteProfile, type ResolvedRemoteTarget } from "./remotes.js";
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
  mcpDiscoverResult,
  mcpListResult,
  mcpResult,
  mcpSessionFromMeta,
} from "@graft/protocol";
import {
  CATALOG_SEARCH_TOOL,
  callCatalogResult,
  catalogMcpTool,
  type CatalogTool,
} from "./catalog.js";
import {
  bindCatalog,
  catalogReady,
  catalogTools,
  refreshCatalog,
  refreshCatalogIfStale,
  watchCatalog,
} from "./mcp-catalog.js";
import {
  createExtensions,
  extensionCapabilities,
  handleExtension,
  taskAugmentedCall,
  type McpExtensions,
} from "./mcp-extensions.js";
import type { TaskContext } from "./mcp-tasks.js";
import { CODE_SURFACE_NAMES, LEGACY_SURFACE_NAMES } from "./mcp-code-mode.js";
import { codeSurfaceCall } from "./mcp-code-tools.js";
import { FIXED_SURFACES, memoryCall } from "./mcp-memory.js";
import { mappedReadCall, mappedReadTools, type MappedReadDeps } from "./mcp-mapped.js";
import type { McpSurface } from "./mcp-registry.js";
import type { ConnectedBrowser } from "./browser-selection.js";
import { assertReadOperation, callMappedOperation } from "./mapped-call.js";
import { resolveTrustedPrincipal } from "@graft/location";
import { SEND_FEEDBACK_TOOL, intentTools, sendFeedbackCall, stripIntent } from "./mcp-feedback.js";
import { RESOURCES, resourceRequest, watchSkills } from "./mcp-resources.js";
import { reply, runToolSafely, text } from "./mcp-reply.js";
import { assessRemoteReadiness } from "./remote-readiness.js";
import { GRAFT_REMOTE_CARRYOVER_TOOL, remoteCarryoverCall } from "./mcp-carryover.js";
import { projectTimeline } from "./execution-timeline.js";
import { GRAFT_REQUESTS_TOOL, graftRequestsCall } from "./mcp-requests.js";
import { receiptPartsOf, receiptStatusOf } from "./receipt-util.js";
import { loadSiteScope, type SiteScope } from "./mcp-site.js";

// The Graft MCP server (stdio and HTTP). Another agent drives the browser itself with Graft's
// tools (browser_code and catalog_search by default; browser_tabs, browser_context, crawl,
// site_mapper on the full surface), manages watchers, searches the mapped-site catalog and reads
// the browser's data / history. There is no embedded agent behind it: calls run in the daemon and
// the user's Chrome, and return when done.
type Json = Record<string, unknown>;
const tools = [
  {
    name: "graft_routine",
    description:
      "Create, list, pause, resume, run, delete or read the history of a Graft watcher. Its check runs on schedule with no model; when it passes, Graft alerts the user and POSTs the webhook if set. Only watchers this origin created are listed or changed; run, failing and history see every watcher. history reads SQLite time-series entries by watcher name or id: timestamp, outcome (fired/unmet/failed), extracted values, summary/diff; secrets are redacted and retention is bounded.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "list", "pause", "resume", "delete", "run", "failing", "history"],
        },
        routineId: { type: "string", maxLength: 100 },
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
  const browser = requestedBrowser
    ? mcpTarget
      ? resolveRemoteProfile(mcpTarget, requestedBrowser)
      : requestedBrowser
    : mcpBrowser;
  // One discrete action is one browser_code cell; the tool lists and the semantics are shared.
  if (name === "browser_action")
    return callBrowserAction(client, rest, chosen, browser, defaultSession, signal);
  const reply = await client.tool(
    {
      kind: "core.tool.call",
      tool: name,
      session: chosen,
      arguments: rest,
      ...(browser ? { browser } : {}),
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
  try {
    return JSON.parse(text);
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
let notifySend: Send = stdoutSend;
let surface: McpSurface = "code";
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

let mappedDataDir: string | undefined;
/** Set for a focused per-site MCP server (`--site`); undefined for the shared Graft server. */
let siteScope: SiteScope | undefined;
/** Connection overrides for the current MCP server: empty means the local core-connection.json. */
let mcpConnection: CoreConnectionOptions = {};
/** Server-pinned Chrome profile; every browser tool call routes only to this profile. */
let mcpBrowser: string | undefined;
/** Named remote target (when any) for per-call profile authorization checks. */
let mcpTarget: ResolvedRemoteTarget | undefined;

async function listConnectedBrowsers(): Promise<ConnectedBrowser[]> {
  const client = await GraftClient.connect(mcpConnection);
  try {
    const reply = await client.browsers();
    if (reply.error) throw new Error(String(reply.error));
    return (reply.browsers as ConnectedBrowser[] | undefined) ?? [];
  } finally {
    client.close();
  }
}

/** How the restricted mapped-read surface runs a granted operation (reads re-verified). */
function mappedDeps(): MappedReadDeps {
  return {
    dataDir: mappedDataDir,
    trustedPrincipal: () => resolveTrustedPrincipal(mappedDataDir),
    // Explicit browser, operator-configured only (GRAFT_BROWSER): mapped calls re-resolve it
    // per call and refuse a disconnected/unknown/ambiguous browser instead of falling back.
    // The gate's resolved identity flows into the mapped call, scoping its session to that
    // one profile and re-verifying it again before execution.
    browser: mcpBrowser ?? (process.env.GRAFT_BROWSER || undefined),
    connectedBrowsers: listConnectedBrowsers,
    runOperation: (site, operation, params, browser) =>
      callMappedOperation(site, operation, params, {
        ...(browser ? { resolvedBrowser: browser } : {}),
        connectedBrowsers: listConnectedBrowsers,
      }),
    effectOf: async (site, operation) => {
      await assertReadOperation(site, operation);
      return "read";
    },
  };
}

/** A started server: feed it client messages, then close it. Used by stdio and HTTP alike. */
export interface McpSession {
  /** One client message; `send` gets its reply (none for a notification). */
  receive(message: Json, send: Send): Promise<void>;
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
  siteScope = options.site ? await loadSiteScope(options.site) : undefined;
  surface = options.surface ?? "code";
  mappedDataDir = options.dataDir;
  notifySend = notify;
  let client: GraftClient | undefined;
  const connection: CoreConnectionOptions = {};
  if (options.host !== undefined || options.browser !== undefined) {
    const resolved = await resolveCliTarget(
      { host: options.host, browser: options.browser },
      { ...(options.token !== undefined ? { token: options.token } : {}) },
    );
    if (resolved.target) {
      connection.endpoint = resolved.target.endpoint;
      connection.token = resolved.target.token;
      connection.invite = resolved.target.invite;
    }
    mcpTarget = resolved.target;
    mcpBrowser = resolved.browser;
  } else {
    mcpTarget = undefined;
    mcpBrowser = undefined;
  }
  mcpConnection = connection;
  bindCatalog(
    () => surface,
    (message) => notifySend(message),
  );
  const stopCatalog = siteScope ? () => undefined : watchCatalog();
  if (!siteScope) void catalogReady();
  const stopSkills = watchSkills((message) => notifySend(message), undefined, siteScope?.site);
  const deps: McpDeps = {
    graft: async () => (client ??= await GraftClient.connect(mcpConnection)),
    pending: new Map<string, AbortController>(),
    conn: { modern: false },
  };
  extensions = createExtensions(
    (method, params) => notifySend({ jsonrpc: "2.0", method, params }),
    (name, args, signal, context) =>
      callToolResult({ name, arguments: args }, deps.graft, undefined, signal, context),
    () => (siteScope ? siteScope.tools : catalogTools()),
    deps.graft,
  );
  return {
    receive: (message, send) => processMcpMessage(message, deps, send),
    close: async () => {
      stopCatalog();
      stopSkills();
      await extensions?.close().catch(() => undefined);
      extensions = undefined;
      siteScope = undefined;
      for (const controller of deps.pending.values()) controller.abort();
      client?.close();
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
  return siteScope ? `graft site ${siteScope.site}` : "graft";
}

function initializeResult(params: Json): Json {
  const asked = params.protocolVersion;
  const version = MCP_PROTOCOLS.find((candidate) => candidate === asked) ?? MCP_PROTOCOLS[0];
  return {
    protocolVersion: version,
    capabilities: {
      tools: { listChanged: !siteScope },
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
  if (surface === "mapped") return mappedReadCall(clean.name, args, mappedDeps());
  if (surface === "data")
    return memoryCall(clean.name, args, async (code) =>
      callChatTool(await graft(), "browser_code", { code }, "mcp-memory", signal),
    );
  if (surface === "code" && CODE_SURFACE_NAMES.has(clean.name))
    return codeCall(clean, graft, session, signal, context, intent);
  if (surface === "legacy" && LEGACY_SURFACE_NAMES.has(clean.name))
    return codeCall(clean, graft, session, signal, context, intent);
  return undefined;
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
  if (siteScope) {
    const scoped = siteScope;
    if (!scoped.tools.some((tool) => tool.name === params.name))
      return runToolSafely(async () => {
        throw new Error(
          `Unknown tool ${params.name}: this server serves only ${scoped.site}'s mapped operations and abilities.`,
        );
      }, text);
    await refuseIrreversibleSyncCall(params.name, context, scoped.tools);
    return runToolSafely(() => callCatalogResult(params.name, args, scoped.tools), text);
  }
  const fixed = await fixedSurfaceCall(clean, graft, session, signal, context, intent);
  if (fixed !== undefined) return fixed;
  if (params.name === "send_feedback" && surface === "full") return sendFeedbackCall(args, intent);
  if (params.name === "catalog_search" || params.name.startsWith("site__")) {
    await refreshCatalogIfStale();
    await refuseIrreversibleSyncCall(params.name, context);
    return runToolSafely(() => callCatalogResult(params.name, args, catalogTools()), text);
  }
  if (CHAT_TOOLS.has(params.name))
    return callChatTool(await graft(), params.name, args, session, signal);
  return runToolSafely(
    async () => text(await callTool(params.name, args, graft, session, signal)),
    text,
  );
}

async function listToolsResult(graft: () => Promise<GraftClient>, modern: boolean): Promise<Json> {
  // Every listed tool gains the optional `intent` property at this one listing point (both
  // transports); the source definitions stay untouched (catalog fingerprints hash them).
  if (siteScope)
    return mcpListResult({ tools: intentTools(siteScope.tools.map(catalogMcpTool)) }, modern);
  if (surface === "mapped")
    return mcpListResult({ tools: intentTools(await mappedReadTools(mappedDeps())) }, modern);
  if (surface !== "full")
    return mcpListResult(
      { tools: intentTools(FIXED_SURFACES[surface as keyof typeof FIXED_SURFACES]) },
      modern,
    );
  const listed = await refreshCatalog(false);
  const every = [...tools, ...listed.map(catalogMcpTool), ...(await chatTools(graft))];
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
  const resource = resourceRequest(method, mcpParams(message), modern, siteScope?.site);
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

/** events/*, tasks/*, or a tools/call that asked to run as a task. */
function extensionRequest(method: string, params: Json): Promise<Json> | undefined {
  if (!extensions) return undefined;
  if (method === "tools/call") return taskAugmentedCall(extensions, params);
  return handleExtension(extensions, method, params);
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
  if (name === "graft_timeline") return timelineCall(args);
  if (name === "graft_remote_readiness") return remoteReadinessCall(args);
  if (name === "graft_remote_carryover") return remoteCarryoverCall(args);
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
  const browser = requestedBrowser
    ? mcpTarget
      ? resolveRemoteProfile(mcpTarget, requestedBrowser)
      : requestedBrowser
    : mcpBrowser;
  const reply = await client.tool(
    {
      kind: "core.tool.call",
      tool,
      session: chooseMcpSession(args.session, defaultSession),
      arguments: args,
      ...(browser ? { browser } : {}),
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

let extensions: McpExtensions | undefined;
