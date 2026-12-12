import { createInterface } from "node:readline";
import { explore } from "./explore.js";
import { readDocs } from "./docs.js";
import { watch } from "./watch.js";
import { listSites, readOverrides, siteName } from "./registry.js";
import { loadCurrentModel } from "./model-refresh.js";
import { siteMapper, type SiteMapper, type SiteMapperOptions } from "./runtime/site-mapper.js";
import type { SiteAction } from "./runtime/actions.js";
import type { ChannelOptions } from "./runtime/channels.js";
import { describeOperation, paramDescription, paramRequired, visibleParams } from "./op-catalog.js";
import { healingCall } from "./heal-call.js";
import { provenWrites, writeLive } from "./live.js";
import { listAbilities, runAbility, type Ability } from "./abilities.js";
import { contentDigest } from "./ability-digest.js";
import { abilityEffect, effectAnnotations, inferEffect, operationEffect } from "./effect.js";
import {
  applyRestrictionOverrides,
  parseRestrictionOverrides,
  RESTRICTION_PARAMETER_SCHEMA,
  restrictionStatus,
  saveRestrictionOverrides,
} from "./restrictions.js";
import { appendRestrictionNotices, withRestrictionNotices } from "./restriction-notice.js";
import type { JsonSchema, Operation, PageEndpoint, Param, SiteModel } from "./types.js";

// A stdio MCP server. With a site: one tool per operation and page endpoint, with typed inputs.
// Without one: tools to list mapped sites, inspect operations and call any of them.

type Json = Record<string, unknown>;
const LIMIT = 60_000;

function paramProperty(
  model: Pick<SiteModel, "operations">,
  op: Operation,
  param: Param,
): JsonSchema {
  return { ...param.schema, description: paramDescription(model, op, param) };
}

function bodyProperties(operation: Operation): Record<string, JsonSchema> {
  const properties = (operation.requestBody?.schema.properties ?? {}) as Record<string, JsonSchema>;
  if (operation.kind === "graphql")
    return { variables: properties.variables ?? { type: "object" } };
  // A body field that was the same in every recording is filled in on replay, not asked for.
  const constants = operation.requestBody?.constants ?? {};
  const defaults = operation.requestBody?.defaults ?? {};
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([name]) => !(name in constants))
      .map(([name, schema]) =>
        name in defaults
          ? [name, { ...schema, description: `optional, defaults to ${String(defaults[name])}` }]
          : [name, schema],
      ),
  );
}

export function operationInputSchema(
  operation: Operation,
  model: Pick<SiteModel, "operations"> = { operations: [operation] },
): Json {
  return inputSchema(operation, model);
}

function inputSchema(operation: Operation, model: Pick<SiteModel, "operations">): Json {
  const properties: Record<string, JsonSchema> = {};
  const visible = visibleParams(operation);
  for (const param of visible) properties[param.name] = paramProperty(model, operation, param);
  for (const [name, schema] of Object.entries(bodyProperties(operation)))
    properties[name] ??= schema;
  if (operation.pagination)
    properties.maxItems = {
      type: "integer",
      description: "Fetch every page, up to this many items",
    };
  const required = visible.filter(paramRequired).map((param) => param.name);
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/** The tool text: what it does, and for a write the page has not proven yet, how to unlock it. */
function toolDescription(op: Operation, proven: ReadonlySet<string> | undefined): string {
  const text = describeOperation(op);
  const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
  if (op.role !== "action" || proven?.has(op.id)) return sentence;
  return `${sentence} ${PROOF_NOTE}`;
}

export const PROOF_NOTE = "Do it once in the page; after that this tool repeats it.";

function toolName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

/**
 * One tool per saved ability, beside the raw operations: the tested tool keeps its stable name
 * while the endpoint moves. Inputs come from the ability's contract; the writes inventory is
 * listed as an inventory, never a gate.
 */
function abilityDescription(ability: Ability, site: string): string {
  const ways = ability.ways?.length ? ability.ways.map((way) => way.kind).join("/") : "";
  const writes = ability.writes?.length ? ability.writes.map((write) => write.what).join(", ") : "";
  const preconditions = ability.preconditions
    ? Object.entries(ability.preconditions)
        .filter(([, value]) => value !== undefined && value !== false)
        .map(([key, value]) => (value === true ? key : `${key}: ${String(value)}`))
        .join(", ")
    : "";
  const details = [
    `a ${ability.kind} ability on ${site}`,
    ways ? `ways ${ways}` : "",
    writes ? `writes ${writes} (inventory, not a permission gate)` : "",
    preconditions ? `preconditions ${preconditions}` : "",
    `version ${contentDigest(ability)}`,
  ].filter(Boolean);
  return `${ability.description ?? ability.name}: ${details.join("; ")}.`;
}

function abilityTools(abilities: readonly Ability[], site: string, used: Set<string>): Json[] {
  return abilities.flatMap((ability) => {
    const name = toolName(ability.name);
    if (!name || used.has(name)) return [];
    used.add(name);
    return [
      {
        name,
        description: abilityDescription(ability, site),
        inputSchema: { type: "object", ...(ability.inputs as Json) },
        annotations: effectAnnotations(abilityEffect(ability)),
      },
    ];
  });
}

export function siteTools(
  model: SiteModel,
  saved: Record<string, SiteAction> = {},
  abilities: readonly Ability[] = [],
  proven?: ReadonlySet<string>,
): Json[] {
  const ops = model.operations.map((op) => ({
    name: toolName(op.id),
    description: toolDescription(op, proven),
    inputSchema: inputSchema(op, model),
    annotations: {
      ...effectAnnotations(operationEffect(op)),
      method: op.method,
      path: op.path,
      host: model.site,
      confidence: op.bucket,
    },
  }));
  const pages = model.pages.map((page: PageEndpoint) => ({
    name: toolName(page.id),
    description: `Data from the ${page.path} page on ${model.site}.`,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(page.params.map((p) => [p.name, { type: "string" }])),
      required: page.params.map((p) => p.name),
    },
    annotations: effectAnnotations("read"),
  }));
  const actions = Object.entries(saved).map(([name, action]) => {
    const effect = inferEffect({
      text: `${name} ${action.description ?? ""} ${action.steps.map((step) => step.operation).join(" ")}`,
      fallback: "write",
    });
    return {
      name: toolName(name),
      description: `${action.description ?? name}: runs ${action.steps.map((step) => step.operation).join(" → ")} on ${model.site} (${effect}).`,
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      annotations: effectAnnotations(effect),
    };
  });
  const tools = [...ops, ...pages, ...actions];
  const used = new Set(tools.map((tool) => String(tool.name)));
  return [...tools, ...abilityTools(abilities, model.site, used)];
}

function listOperations(
  model: SiteModel,
  saved: Record<string, SiteAction>,
  abilities: readonly Ability[] = [],
): Json {
  return {
    operations: siteTools(model, saved, abilities).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input: tool.inputSchema,
    })),
    channels: model.channels.map((channel) => ({
      id: channel.id,
      kind: channel.kind,
      url: channel.url,
    })),
  };
}

function channelOptions(args: Json): ChannelOptions {
  return {
    ...(Array.isArray(args.send) ? { send: args.send as unknown[] } : {}),
    ...(typeof args.seconds === "number" ? { seconds: args.seconds } : {}),
    ...(typeof args.match === "string" ? { match: args.match } : {}),
  };
}

const GENERAL_TOOLS: Json[] = [
  {
    name: "list_sites",
    description: "Sites mapped into typed APIs.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_operations",
    description: "A site's operations with their parameters.",
    inputSchema: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
  },
  {
    name: "call_operation",
    description:
      "Call one of a site's operations (or page endpoints) as the user, through their browser session.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        operation: { type: "string" },
        params: { type: "object" },
        maxItems: { type: "integer" },
        restrictions: RESTRICTION_PARAMETER_SCHEMA,
      },
      required: ["site", "operation"],
    },
  },
  {
    name: "site_restrictions",
    description:
      "What is slowing a site now, and lift it when the user asks: the 24-hour API pause after a bot check, the human volume cap, API pacing or the 10-minute 429 slowdown. Every answer says what happened in plain English.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        unpauseApi: { type: "boolean" },
        volumeCap: {
          oneOf: [
            { type: "string", enum: ["off", "reset"] },
            {
              type: "object",
              properties: {
                readsPerMinute: { type: "integer" },
                writesPerSecond: { type: "number" },
                lanes: { type: "integer" },
              },
            },
          ],
        },
        pace: {
          oneOf: [
            { type: "string", enum: ["reset"] },
            {
              type: "object",
              properties: { perSecond: { type: "number" }, burst: { type: "integer" } },
            },
          ],
        },
        clear429: { type: "boolean" },
        persist: { type: "boolean" },
      },
      required: ["site"],
    },
  },
  {
    name: "watch_operation",
    description:
      "Call an operation again and get only the items that are new or changed since the last check of the same watch (new listings, price changes, new messages). The first check returns first: true.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        operation: { type: "string" },
        params: { type: "object" },
        key: { type: "string", description: "Field identifying an item (default: id, url, ...)." },
        items: { type: "string", description: "Dot path to the list in the result." },
      },
      required: ["site", "operation"],
    },
  },
  {
    name: "run_action",
    description:
      "Run one of a site's saved multi-step actions (list_operations shows them): its operations run in order, each step's result feeding the next.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        action: { type: "string" },
        inputs: { type: "object" },
      },
      required: ["site", "action"],
    },
  },
  {
    name: "listen_channel",
    description:
      "Open one of a site's live channels (WebSocket or event stream, see list_operations) from its page, send messages, listen for a while and return what arrived.",
    inputSchema: {
      type: "object",
      properties: {
        site: { type: "string" },
        channel: { type: "string" },
        send: { type: "array", description: "Messages to send once connected (WebSocket)." },
        seconds: { type: "number", description: "How long to listen (default 10, at most 120)." },
        match: { type: "string", description: "Keep only messages containing this text." },
      },
      required: ["site", "channel"],
    },
  },
  {
    name: "site_docs",
    description:
      "A mapped site's published API documents (OpenAPI/Swagger) and GraphQL schemas, read from its page with the user's session: operations nobody has clicked yet. Saves them in the site's folder.",
    inputSchema: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
  },
  {
    name: "explore_sites",
    description:
      "Map sites by name: an AI agent uses each one in the browser (search, filters, pages, details) while it is recorded, then builds its API. Needs a connected model.",
    inputSchema: {
      type: "object",
      properties: {
        sites: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
        goal: { type: "string", description: "Extra things to do on each site." },
        actions: {
          type: "boolean",
          description:
            "Also map actions (like, send, post, buy) in dry run: their requests are recorded and blocked, never sent.",
        },
      },
      required: ["sites"],
    },
  },
];

async function callTool(api: SiteMapper, operation: string, params: Json): Promise<unknown> {
  if (api.pageEndpoint(operation))
    return api.fetchPage(operation, params as Record<string, string>);
  const op = api.operation(operation);
  // A write goes through the proof gate: proven once in the page, then repeated here.
  if (op.role === "action") return writeLive(api.site, operation, params);
  // maxItems pages through (or answers NO_PAGINATION) inside the call; a heal answers in the same call.
  return healingCall(api.site, operation, params);
}

function watchTool(args: Json): Promise<unknown> {
  return watch(String(args.site), String(args.operation), (args.params as Json | undefined) ?? {}, {
    ...(typeof args.key === "string" ? { key: args.key } : {}),
    ...(typeof args.items === "string" ? { items: args.items } : {}),
  });
}

async function siteRestrictions(args: Json): Promise<unknown> {
  const site = siteName(String(args.site));
  const overrides = parseRestrictionOverrides({
    unpauseApi: args.unpauseApi,
    volumeCap: args.volumeCap,
    pace: args.pace,
    clear429: args.clear429,
  });
  if (overrides) {
    applyRestrictionOverrides(site, overrides);
    if (args.persist !== false) await saveRestrictionOverrides(site, overrides);
  }
  return restrictionStatus(site);
}

function generalDispatch(
  api: (name: string) => Promise<SiteMapper>,
): Record<string, (args: Json) => Promise<unknown>> {
  return {
    list_sites: () => listSites(),
    list_operations: async (args) => {
      const found = await loadCurrentModel(String(args.site));
      if (!found) throw new Error(`${String(args.site)} is not mapped`);
      return listOperations(
        found,
        (await readOverrides(found.site)).actions ?? {},
        await listAbilities(found.site).catch(() => []),
      );
    },
    run_action: async (args) =>
      (await api(String(args.site))).action(
        String(args.action),
        (args.inputs as Json | undefined) ?? {},
      ),
    listen_channel: async (args) =>
      (await api(String(args.site))).channel(String(args.channel), channelOptions(args)),
    watch_operation: watchTool,
    site_docs: (args) => readDocs(String(args.site)),
    site_restrictions: siteRestrictions,
    explore_sites: (args) =>
      explore(args.sites as string[], {
        ...(typeof args.goal === "string" ? { goal: args.goal } : {}),
        ...(args.actions === true ? { actions: true } : {}),
        ...(args.quiet === false ? { quiet: false } : {}),
        ...(typeof args.parallel === "number" ? { parallel: args.parallel } : {}),
      }),
    call_operation: async (args) => {
      const maxItems = typeof args.maxItems === "number" ? { maxItems: args.maxItems } : {};
      return callTool(await api(String(args.site)), String(args.operation), {
        ...((args.params as Json | undefined) ?? {}),
        ...maxItems,
      });
    },
  };
}

function textResult(value: unknown, isError = false): Json {
  let text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "null");
  if (text.length > LIMIT)
    text = text.slice(0, LIMIT) + `\n[${text.length - LIMIT} more characters clipped]`;
  return { content: [{ type: "text", text }], isError };
}

/** Every listed tool also accepts the optional `intent` note the graft MCP server strips. */
function withIntent(tool: Json): Json {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return tool;
  const properties = (schema as Json).properties;
  const base =
    properties !== null && typeof properties === "object" && !Array.isArray(properties)
      ? (properties as Json)
      : {};
  if ("intent" in base) return tool;
  const intent = {
    type: "string",
    maxLength: 200,
    description: "Optional purpose in your words (local only, never sent to sites).",
  };
  return { ...tool, inputSchema: { ...(schema as Json), properties: { ...base, intent } } };
}

function initializeResult(params: Json, model: SiteModel | undefined): Json {
  return {
    protocolVersion:
      typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: model ? `site-to-api ${model.site}` : "site-to-api", version: "0.1.0" },
  };
}

function callSite(args: Json, model: SiteModel | undefined): string | undefined {
  return model?.site ?? (typeof args.site === "string" ? siteName(args.site) : undefined);
}

/** Per-call `restrictions`: applied once, then removed so it never reaches an operation's params. */
function applyCallOverrides(args: Json, site: string | undefined): void {
  if (args.restrictions === undefined || !site) return;
  const overrides = parseRestrictionOverrides(args.restrictions);
  if (overrides) applyRestrictionOverrides(site, overrides);
  delete args.restrictions;
}

export async function runMcpServer(site?: string, options: SiteMapperOptions = {}): Promise<void> {
  const apis = new Map<string, Promise<SiteMapper>>();
  const api = (name: string) => {
    const key = siteName(name);
    if (!apis.has(key)) apis.set(key, siteMapper(key, options));
    return apis.get(key) as Promise<SiteMapper>;
  };
  const model = site ? await loadCurrentModel(site) : undefined;
  if (site && !model) throw new Error(`${siteName(site)} is not mapped yet.`);
  const saved = model ? ((await readOverrides(model.site)).actions ?? {}) : {};
  const abilities = model ? await listAbilities(model.site).catch(() => []) : [];
  const proven = async () => (model ? await provenWrites(model.site) : new Set<string>());
  const siteTool = async (current: SiteModel, name: unknown, args: Json): Promise<unknown> => {
    const ids = [...current.operations.map((op) => op.id), ...current.pages.map((p) => p.id)];
    const id = ids.find((item) => toolName(item) === name);
    const action = Object.keys(saved).find((item) => toolName(item) === name);
    if (!id && action) return (await api(current.site)).action(action, args);
    const ability = abilities.find((item) => toolName(item.name) === name);
    if (!id && ability) return runAbility(current.site, ability.name, args, {});
    if (!id) throw new Error(`Unknown tool ${String(name)}`);
    return callTool(await api(current.site), id, args);
  };
  const general = generalDispatch(api);
  const generalTool = (name: unknown, args: Json): Promise<unknown> => {
    const run = general[String(name)];
    if (!run) throw new Error(`Unknown tool ${String(name)}`);
    return run(args);
  };
  const handle = async (message: Json): Promise<unknown> => {
    const params = (message.params ?? {}) as Json;
    if (message.method === "initialize") return initializeResult(params, model);
    if (message.method === "ping") return {};
    if (message.method === "tools/list")
      return {
        tools: (model ? siteTools(model, saved, abilities, await proven()) : GENERAL_TOOLS).map(
          withIntent,
        ),
      };
    if (message.method !== "tools/call")
      throw new Error(`Unsupported method: ${String(message.method)}`);
    const args = (params.arguments ?? {}) as Json;
    const site = callSite(args, model);
    applyCallOverrides(args, site);
    // A caller's `intent` is dropped here, like `restrictions` above, so it can never become
    // an operation parameter or reach the site. This server does not record it.
    delete args.intent;
    try {
      const result = model
        ? await siteTool(model, params.name, args)
        : await generalTool(params.name, args);
      return textResult(withRestrictionNotices(site, result));
    } catch (error) {
      return textResult(appendRestrictionNotices(site, error).message, true);
    }
  };
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    if (message.id === undefined) continue;
    void handle(message).then(
      (result) =>
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n"),
      (error: unknown) =>
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          }) + "\n",
        ),
    );
  }
}
