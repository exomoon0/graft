import { rememberWatcherSession } from "./watcher-session-owner.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_CRAWL_ACTIONS,
  AGENT_SITE_MAPPER_ACTIONS,
  crawlTool,
  siteMapperTool,
  toolSchema,
  type CrawlToolInput,
  type SiteMapperToolInput,
} from "@browserkit/tools/definitions";
import { writeOutput, type PageResult } from "@browserkit/tools/browser-crawl";
import { browserContextCode, browserContextDescription } from "@browserkit/tools/context";
import { isSiteHelperRequest, siteHelperCall } from "@browserkit/tools/site-to-api";
import type { RoutineOwnerScope } from "@graft/domain";
import type { BrowserControlService } from "./browser-control-service.js";
import { createGraftHostHandler } from "./host-requests.js";
import { serveMcpCall, type McpBridge } from "./mcp-code-bridge.js";
import { isSavedReadRequest, putSavedRead } from "./saved-reads.js";
import {
  boundedResult,
  errorResult,
  fullOutput,
  textResult,
  type ToolText,
} from "./site-tool-output.js";
import { runCheck } from "./crawl-check.js";
import {
  inChat,
  sessionChatId,
  siteMapperRequest,
  type BrowserToolRunner,
} from "./site-browser.js";
import { cellWorkspaceCall } from "./workspace-call.js";
import {
  CORE_BROWSER_TIMEOUT_MAX,
  browserCodeActionsOf,
  browserCodeTraceFields,
  type BrowserCodeActionTrace,
} from "@graft/protocol";

// The browser tools for agents outside Graft, through the Graft MCP server and `graft tool`:
// browser_code, browser_tabs, browser_context, browser_identity, browser_handoff, crawl and
// site_mapper, run in the user's Chrome through the daemon's executor. Each outside session has
// its own browser runtime, tabs and workspace. There is no model in this layer: page.observe /
// page.act / page.extract answer NEEDS_MODEL, exactly as a CLI cell without a chat around it
// always did.

export interface ExternalToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface ExternalToolResult {
  content: { type: string; [key: string]: unknown }[];
  isError: boolean;
  /** The JSON value a browser_code cell returned. Absent for tools that have none. */
  value?: unknown;
  /** Allowlisted `graft trace` fields from the cell envelope (tabId, origin+path, boolean). */
  tabId?: number;
  url?: string;
  actions_completed?: boolean;
  /** Allowlisted per-action recorder metadata (never typed values or secrets). */
  actions?: BrowserCodeActionTrace[];
}

export interface ExternalToolsDeps {
  browser: BrowserControlService;
  dataDirectory: string;
  mcpBridge?: McpBridge;
  watcherOwner?: RoutineOwnerScope;
}

const SESSION = {
  type: "string",
  maxLength: 100,
  description: "Session name: calls in one session share variables, tabs and files.",
};

/** The browserkit tool schema with the outside session name added, as the old list did. */
function withSession(schema: unknown): Record<string, unknown> {
  const base = (schema ?? {}) as { properties?: Record<string, unknown> };
  return { ...base, properties: { ...(base.properties ?? {}), session: SESSION } };
}

const TABS_CODE =
  "(async () => ({ identity: await browser.identity.connection(), tabs: (await browser.tabs()).map((tab) => ({ tabId: tab.target?.tabId, title: tab.title, url: tab.url, target: tab.target })) }))()";

/** MCP browser_code deadline: bounded default, hard ceiling shared with Core's schema. */
export const MCP_BROWSER_CELL_TIMEOUT_MS = 60_000;
export const MCP_BROWSER_CELL_MIN_MS = 1_000;
export const MCP_BROWSER_CELL_MAX_MS = CORE_BROWSER_TIMEOUT_MAX;
type Content = { type: string; [key: string]: unknown };

/** Validate the optional MCP timeoutMs argument, falling back to the bounded default. */
export function boundedMcpCellTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MCP_BROWSER_CELL_TIMEOUT_MS;
  return Math.min(Math.max(Math.trunc(value), MCP_BROWSER_CELL_MIN_MS), MCP_BROWSER_CELL_MAX_MS);
}

export function externalToolDefinitions(): ExternalToolDefinition[] {
  return [
    {
      name: "browser_code",
      description:
        "Run JavaScript in the user's real Chrome, in a persistent realm: browser.*, page.*, site.*, human.*, mcp.* and help(topic). Variables survive between calls in one session. " +
        "browser.identity.connection() shows the connected hostName, profileName and clientInstanceId even with no tabs; browser.handoff(tab, options) opens an interactive hand-off link. " +
        "Batch steps to avoid round trips; prefer crawl to read and browser_code to act.",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", minLength: 1, maxLength: 16000 },
          session: SESSION,
          timeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 600000,
            description: "Cell deadline in ms (default 60000, max 600000).",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_tabs",
      description:
        "List the open tabs of the user's Chrome, with the ids to use in browser_code (bu.use(id); no attaching needed). Returns {identity, tabs}; identity names the connected hostName, profileName and clientInstanceId even when tabs is empty.",
      inputSchema: {
        type: "object",
        properties: { session: SESSION },
        additionalProperties: false,
      },
    },
    {
      name: "browser_context",
      description: browserContextDescription,
      inputSchema: {
        type: "object",
        properties: {
          request: { type: "string", maxLength: 300 },
          days: { type: "integer", minimum: 1, maximum: 3650 },
          session: SESSION,
        },
        additionalProperties: false,
      },
    },
    {
      name: "browser_identity",
      description:
        "Which connected browser this session is on: real hostName, profileName (null when unnamed) and clientInstanceId, even when no tabs are open. Same fields as browser.identity.connection() and browser.context().identity.",
      inputSchema: {
        type: "object",
        properties: { session: SESSION },
        additionalProperties: false,
      },
    },
    {
      name: "browser_handoff",
      description:
        "Open one single-use hand-off link for a human. With {kind:'auth', site, account} it opens one unified sign-in card with two choices: use the active session already signed in on a paired Chrome (a real human click on the card is the approval for scoped carryover) or sign in manually in the live viewer. Give the person url (it carries a single-use token) and never log or store it; the caller never approves. With tabId it opens the existing live single-use viewer for one tab and pauses the agent on that tab until Hand Back. Returns {id, url, link, expiresAt, ttlSeconds, bind, mode, ...}; auth receipts also carry {kind:'auth', site, account, choices, source}. Read-only live viewers for rows/frames stay separate as browser.liveView().",
      inputSchema: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["auth"],
            description: "auth: unified sign-in card for {site, account}.",
          },
          site: { type: "string", minLength: 1, maxLength: 253 },
          account: { type: "string", minLength: 1, maxLength: 200 },
          tabId: { type: "integer", minimum: 0 },
          tab: { type: "integer", minimum: 0, description: "Alias of tabId." },
          bind: { type: "string", minLength: 1, maxLength: 120 },
          publicUrl: { type: "string", minLength: 1, maxLength: 2000 },
          ttlSeconds: { type: "number", minimum: 5, maximum: 3600 },
          reconnectGraceSeconds: { type: "number", minimum: 0, maximum: 3600 },
          session: SESSION,
        },
        additionalProperties: false,
      },
    },
    {
      name: "crawl",
      description: crawlTool.description,
      inputSchema: withSession(toolSchema(crawlTool, AGENT_CRAWL_ACTIONS, ["api"])),
    },
    {
      name: "site_mapper",
      description: siteMapperTool.description,
      inputSchema: withSession(toolSchema(siteMapperTool, AGENT_SITE_MAPPER_ACTIONS)),
    },
  ];
}

export async function callExternalTool(
  deps: ExternalToolsDeps,
  name: string,
  session: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  adBlock?: boolean,
): Promise<ExternalToolResult> {
  const full = args.__uxFull === true;
  const clean = { ...args };
  delete clean.__uxFull;
  if (signal?.aborted)
    return asResult(
      errorResult(
        new Error("MCP_REQUEST_CANCELLED: the tool call was cancelled before it started."),
      ),
    );
  const execute = (): Promise<ExternalToolResult> =>
    dispatch(deps, name, session, clean, signal, adBlock);
  return full ? fullOutput(execute) : execute();
}

async function dispatch(
  deps: ExternalToolsDeps,
  name: string,
  session: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  adBlock?: boolean,
): Promise<ExternalToolResult> {
  const chatId = sessionChatId("external", session);
  if (deps.watcherOwner) rememberWatcherSession(chatId, deps.watcherOwner.principal);
  const workspace = join(deps.dataDirectory, "workspaces", chatId);
  await mkdir(workspace, { recursive: true });
  const simple = await simpleBrowserTool(deps, name, chatId, workspace, args, signal, adBlock);
  if (simple !== undefined) return simple;
  try {
    if (name === "crawl")
      return asResult(
        await inChat(chatId, () =>
          crawlAction(args as unknown as CrawlToolInput, workspace, signal),
        ),
      );
    if (name === "site_mapper")
      return asResult(
        await inChat(chatId, () =>
          siteMapperAction(args as unknown as SiteMapperToolInput, workspace, signal),
        ),
      );
  } catch (error) {
    return asResult(errorResult(error));
  }
  throw new Error(`Unknown tool ${name}`);
}

async function simpleBrowserTool(
  deps: ExternalToolsDeps,
  name: string,
  chatId: string,
  workspace: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  adBlock?: boolean,
): Promise<ExternalToolResult | undefined> {
  if (name === "browser_tabs")
    return browserCode(deps, chatId, workspace, TABS_CODE, args, signal, adBlock);
  if (name === "browser_identity")
    return browserCode(
      deps,
      chatId,
      workspace,
      "return await browser.identity.connection()",
      args,
      signal,
      adBlock,
    );
  if (name === "browser_handoff")
    return browserHandoff(deps, chatId, workspace, args, signal, adBlock);
  if (name === "browser_code") {
    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) return asResult(errorResult(new Error("browser_code needs code")));
    if (code.length > 16_000)
      return asResult(errorResult(new Error("browser_code code is over 16000 characters")));
    return browserCode(deps, chatId, workspace, code, args, signal, adBlock);
  }
  if (name === "browser_context") {
    const input = {
      ...(typeof args.request === "string" ? { request: args.request } : {}),
      ...(typeof args.days === "number" ? { days: args.days } : {}),
    };
    return browserCode(deps, chatId, workspace, browserContextCode(input), args, signal, adBlock);
  }
  return undefined;
}

function asResult(outcome: ToolText): ExternalToolResult {
  return {
    content: outcome.content as Content[],
    isError: outcome.isError === true,
  };
}

function browserHandoff(
  deps: ExternalToolsDeps,
  chatId: string,
  workspace: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  adBlock?: boolean,
): Promise<ExternalToolResult> {
  if (args.kind === "auth") {
    const options: Record<string, unknown> = {
      kind: "auth",
      site: args.site,
      account: args.account,
    };
    for (const key of ["tabId", "tab", "bind", "publicUrl", "ttlSeconds", "reconnectGraceSeconds"])
      if (args[key] !== undefined) options[key] = args[key];
    return browserCode(
      deps,
      chatId,
      workspace,
      `return await browser.handoff(${JSON.stringify(options)})`,
      args,
      signal,
      adBlock,
    );
  }
  if (args.kind !== undefined)
    return Promise.resolve(
      asResult(errorResult(new Error("browser_handoff kind must be auth when provided"))),
    );
  const rawTab = args.tabId !== undefined ? args.tabId : args.tab;
  if (typeof rawTab !== "number" || !Number.isSafeInteger(rawTab) || rawTab < 0)
    return Promise.resolve(
      asResult(errorResult(new Error("browser_handoff needs a non-negative tabId"))),
    );
  const options: Record<string, unknown> = {};
  for (const key of ["bind", "publicUrl", "ttlSeconds", "reconnectGraceSeconds"])
    if (args[key] !== undefined) options[key] = args[key];
  return browserCode(
    deps,
    chatId,
    workspace,
    `return await browser.handoff(${rawTab}, ${JSON.stringify(options)})`,
    args,
    signal,
    adBlock,
  );
}

async function browserCode(
  deps: ExternalToolsDeps,
  chatId: string,
  workspace: string,
  code: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  adBlock?: boolean,
): Promise<ExternalToolResult> {
  const timeoutMs = boundedMcpCellTimeout(args.timeoutMs);
  const skills = join(deps.dataDirectory, "site-skills");
  const savedReads = join(deps.dataDirectory, "saved-reads");
  // Tie host calls (mcp.*) to this cell: when its deadline expires or the caller cancels, any
  // still-running MCP request is aborted instead of continuing a possible write in the background.
  const cell = new AbortController();
  const forwardAbort = (): void =>
    cell.abort(signal?.reason ?? new Error("MCP_REQUEST_CANCELLED: the browser cell ended."));
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  const host = createGraftHostHandler({
    source: "external",
    ...(deps.watcherOwner ? { watcherOwner: deps.watcherOwner } : {}),
    siteMapper: (request) => siteMapperRequest(chatId, request),
    extra: (request) =>
      skillRequest(request, skills) ??
      savedReadRequest(request, savedReads) ??
      cellWorkspaceCall(request, workspace),
  });
  const run: BrowserToolRunner = (id, toolCallId, input, runSignal) =>
    deps.browser.execute(id, toolCallId, input, runSignal);
  let output: string;
  try {
    output = await run(
      chatId,
      `external-${randomUUID()}`,
      {
        codeCell: {
          code,
          timeoutMs,
          ...(adBlock !== undefined ? { adBlock } : {}),
          ownerTitle: "Session · " + chatId.slice(0, 8),
          onCall: (request, callSignal) => {
            const signalForCall = callSignal
              ? AbortSignal.any([cell.signal, callSignal])
              : cell.signal;
            return (
              mcpRequest(request, deps.mcpBridge, signalForCall) ??
              host(request, { source: "external", scope: chatId }) ??
              Promise.resolve({ error: "UNSUPPORTED" })
            );
          },
          onProgress: () => undefined,
        },
      },
      signal,
    );
  } finally {
    cell.abort(new Error("MCP_REQUEST_CANCELLED: the browser cell ended."));
    signal?.removeEventListener("abort", forwardAbort);
  }
  return cellResult(output, timeoutMs);
}

function mcpRequest(
  request: unknown,
  bridge: McpBridge | undefined,
  signal?: AbortSignal,
): Promise<unknown> | undefined {
  const value = (request as { mcp?: Record<string, unknown> } | null)?.mcp;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return serveMcpCall(value, bridge, signal);
}

function skillRequest(request: unknown, skills: string): Promise<unknown> | undefined {
  if (!isSiteHelperRequest(request)) return undefined;
  return siteHelperCall(skills, request);
}

function savedReadRequest(request: unknown, savedReads: string): Promise<unknown> | undefined {
  if (!isSavedReadRequest(request)) return undefined;
  return putSavedRead(savedReads, request.savedRead.url, request.savedRead.text).then((saved) => ({
    saved,
  }));
}

function cellResult(output: string, timeoutMs = MCP_BROWSER_CELL_TIMEOUT_MS): ExternalToolResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output) as unknown;
  } catch {
    return { content: [{ type: "text", text: output }], isError: false };
  }
  const images = new Map<string, { data: string; mimeType: string }>();
  stripScreenshots(parsed, images);
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  addTimeoutHint(record, timeoutMs);
  const trace = browserCodeTraceFields(parsed);
  const actions = browserCodeActionsOf(parsed);
  return {
    content: [
      { type: "text", text: JSON.stringify(parsed) },
      ...[...images.values()].slice(-3).map((image) => ({ type: "image", ...image })),
    ],
    isError: typeof record.error === "string" && record.error.length > 0,
    ...("value" in record ? { value: record.value } : {}),
    ...(trace.tabId !== undefined ? { tabId: trace.tabId } : {}),
    ...(trace.url ? { url: trace.url } : {}),
    ...(trace.actionsCompleted !== undefined ? { actions_completed: trace.actionsCompleted } : {}),
    ...(actions.length ? { actions } : {}),
  };
}

function addTimeoutHint(record: Record<string, unknown>, timeoutMs: number): void {
  if (typeof record.error === "string" && record.error.startsWith("TIMEOUT"))
    record.error = `${record.error}; this MCP call used timeoutMs=${timeoutMs} (max ${MCP_BROWSER_CELL_MAX_MS}); pass a larger timeoutMs to allow more time.`;
}

function stripScreenshots(
  value: unknown,
  images: Map<string, { data: string; mimeType: string }>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) stripScreenshots(item, images);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (
    record.kind === "screenshot" &&
    typeof record.dataBase64 === "string" &&
    typeof record.mimeType === "string"
  ) {
    images.set(String(record.screenshotId ?? images.size), {
      data: record.dataBase64,
      mimeType: record.mimeType,
    });
    delete record.dataBase64;
    return;
  }
  for (const item of Object.values(record)) stripScreenshots(item, images);
}

// crawl: the actions and parameters are browserkit's; Graft saves results in the session
// workspace and scopes browser calls to the session (via inChat above).

function preview(page: PageResult, chars = 600): Record<string, unknown> {
  const text = page.fitMarkdown ?? page.markdown ?? page.text ?? "";
  return {
    url: page.finalUrl ?? page.url,
    status: page.status,
    title: page.title,
    ...(page.error ? { error: page.error } : {}),
    preview: text.slice(0, chars),
  };
}

async function savePage(page: PageResult, workspace: string | undefined): Promise<ToolText> {
  const reply: Record<string, unknown> = {
    ...preview(page),
    ...(page.score !== undefined ? { score: page.score } : {}),
  };
  if (!workspace) return textResult(reply);
  const folder = join("crawls", new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(join(workspace, folder), { recursive: true });
  await writeOutput([page], join(workspace, folder));
  return textResult({ ...reply, savedIn: folder.replace(/\\/g, "/") });
}

async function saveCrawl(pages: PageResult[], workspace: string | undefined): Promise<ToolText> {
  let saved: string | undefined;
  if (workspace && pages.length) {
    const folder = join("crawls", new Date().toISOString().replace(/[:.]/g, "-"));
    await mkdir(join(workspace, folder), { recursive: true });
    await writeOutput(pages, join(workspace, folder));
    saved = folder.replace(/\\/g, "/");
  }
  return boundedResult(
    {
      pages: pages.length,
      ...(saved ? { savedIn: saved } : {}),
      results: pages.map((page) => preview(page, 300)),
    },
    workspace,
    "crawls",
    "summary",
  );
}

async function crawlAction(
  input: CrawlToolInput,
  workspace: string,
  signal?: AbortSignal,
): Promise<ToolText> {
  if (input.action === "check") return runCheck(input, workspace);
  const value = await crawlTool.run(input, { ...(signal ? { signal } : {}) });
  if (input.action === "crawl") return saveCrawl(value as PageResult[], workspace);
  if (input.action === "scrape") return savePage(value as PageResult, workspace);
  if (input.action === "map") return boundedResult(value, workspace, "crawls", "map");
  if (input.action === "find") return boundedResult(value, workspace, "crawls", "find");
  return textResult(value);
}

// site_mapper: the actions and parameters are browserkit's; Graft adds the session workspace,
// a bounded preview and the action proof. Explore runs without a model in the slim daemon.

function siteOf(input: SiteMapperToolInput): string {
  return input.site ?? input.name ?? "site";
}

function label(input: SiteMapperToolInput): string {
  const site = siteOf(input);
  return input.operation ? `${site}-${input.action}-${input.operation}` : `${site}-${input.action}`;
}

function repairedVersionOf(record: Record<string, unknown> | undefined): number | undefined {
  const healed =
    record?.healed && typeof record.healed === "object"
      ? (record.healed as { toVersion?: unknown })
      : undefined;
  const version = healed?.toVersion ?? record?.toVersion;
  return typeof version === "number" && Number.isInteger(version) && version > 0
    ? version
    : undefined;
}

function abilityProof(
  action: "action" | "heal",
  site: string | undefined,
  result: unknown,
): Record<string, unknown> | undefined {
  const record =
    result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
  const repairedVersion = repairedVersionOf(record);
  if (action === "heal") {
    return repairedVersion ? { repairedVersion, ...(site ? { site } : {}) } : undefined;
  }
  const proof: Record<string, unknown> = { usedAbility: true };
  if (record?.compiled === true) {
    proof.usedApi = true;
    proof.compiled = true;
  }
  if (repairedVersion) proof.repairedVersion = repairedVersion;
  if (site) proof.site = site;
  return proof;
}

function proofForAction(
  input: SiteMapperToolInput,
  result: unknown,
): Record<string, unknown> | undefined {
  const site = typeof input.site === "string" && input.site.trim() ? input.site.trim() : undefined;
  if (input.action === "call" || input.action === "watch") {
    return site ? { usedApi: true, site } : { usedApi: true };
  }
  if (input.action === "action" || input.action === "heal") {
    return abilityProof(input.action, site, result);
  }
  return undefined;
}

async function siteMapperAction(
  input: SiteMapperToolInput,
  workspace: string,
  signal?: AbortSignal,
): Promise<ToolText> {
  const result = await siteMapperTool.run(input, {
    workspace,
    ...(signal ? { signal } : {}),
  });
  if (input.action === "explore" || input.action === "operations" || input.action === "import")
    return textResult(result);
  if (input.action === "sites") {
    const siteResult = result as { sites: unknown[] };
    return textResult(
      siteResult.sites.length
        ? result
        : {
            ...siteResult,
            next: "Nothing is mapped yet. Sites you use in browser_code are learned as you go.",
          },
    );
  }
  const output = await boundedResult(result, workspace, "site-mapper", label(input));
  const proof = proofForAction(input, result);
  return proof ? { ...output, details: { ...(output.details ?? {}), proof } } : output;
}
