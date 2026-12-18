import { offeredOperations } from "./op-hygiene.js";
import { sourceMaps } from "./sourcemap-read.js";
import { operationEffect } from "./effect.js";
import { formatPace, paceExpectedMs, setBatchRate } from "./pace.js";
import { listSites, siteName } from "./registry.js";
import { loadCurrentModel } from "./model-refresh.js";
import { liveHealDeps, healingCall } from "./heal-call.js";
import { describeOperation, filledDefaults, paramRequired, visibleParams } from "./op-catalog.js";
import { code } from "./code.js";
import { HEAL_TIMEOUT, healDeadlineMs, withDeadline } from "./deadline.js";
import { healOpFromBundle } from "./bundle-heal-run.js";
import type { Params } from "./runtime/request.js";
import { siteMapper } from "./runtime/site-mapper.js";
import { watch } from "./watch.js";
import { learnBlocked, learnLive, undoLive, writeLive } from "./live.js";
import { rewindForOperation } from "./rewind.js";
import { applyRestrictionOverrides, parseRestrictionOverrides } from "./restrictions.js";
import { appendRestrictionNotices, withRestrictionNotices } from "./restriction-notice.js";
import { prepareShape, projectShape } from "./shapes.js";

// Requests from browser code (the `siteMapper` global in browserkit's runtime): a
// browser cell, or a watcher's check, can list mapped sites, call or watch their operations, run
// their saved actions and listen on their live channels.

export interface SiteMapperRequest {
  siteMapper:
    | "sites"
    | "operations"
    | "call"
    | "heal"
    | "watch"
    | "action"
    | "channel"
    | "learn-live"
    | "write"
    | "undo"
    | "rewind"
    | "code"
    | "sourcemaps"
    | "export"
    | "pace";
  site?: string;
  url?: string;
  options?: Record<string, unknown>;
  operation?: string;
  params?: Params;
  /** Saved output shape name for this call (see shapes.ts); unknown names fail closed. */
  shape?: string;
  /** Restricted mapped calls may only dispatch a read from the resolved model. */
  readOnly?: boolean;
  key?: string;
  items?: string;
  name?: string;
  /** learn-live: the capture of one step (HAR, entries tagged with _step). */
  har?: unknown;
  /** learn-live: the page asked the user to approve what this capture did. */
  approved?: boolean;
  /** A one-call override the user asked for: unpause, volume cap, pace, 429 slowdown. */
  restrictions?: unknown;
}

export function isSiteMapperRequest(value: unknown): value is SiteMapperRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { siteMapper?: unknown }).siteMapper === "string"
  );
}

function required(value: unknown, what: string): string {
  if (typeof value !== "string" || !value) throw new Error(`siteMapper: give the ${what}`);
  return value;
}

async function operations(site: string): Promise<unknown> {
  const model = await loadCurrentModel(site);
  if (!model) throw new Error((await learnBlocked(site)) ?? `${site} is not mapped yet`);
  return offeredOperations(model.operations).map((op) => {
    const defaults = filledDefaults(op);
    return {
      id: op.id,
      what: describeOperation(op),
      method: op.method,
      path: op.path,
      effect: operationEffect(op),
      ...(op.role === "action" ? { writes: true } : {}),
      ...(op.steps?.[0] ? { sentBy: op.steps[0] } : {}),
      params: visibleParams(op).map((p) => p.name),
      ...(visibleParams(op).some((p) => !paramRequired(p))
        ? {
            optional: visibleParams(op)
              .filter((p) => !paramRequired(p))
              .map((p) => p.name),
          }
        : {}),
      ...(defaults.length ? { defaults } : {}),
      ...(op.pagination ? { paginated: true } : {}),
    };
  });
}

async function restrictedRead(site: string, operation: string, params: Params): Promise<unknown> {
  const model = await loadCurrentModel(site);
  const selected = model?.operations.find((item) => item.id === operation);
  if (!model || !selected || operationEffect(selected) !== "read")
    throw new Error("PERMISSION_NEEDED: this mapped operation is not a read on the destination");
  const api = await siteMapper(site, {
    model,
    transport: "page",
    session: false,
    refreshSession: false,
  });
  return api.call(operation, params);
}

type Handler = (site: string, request: SiteMapperRequest) => Promise<unknown>;

const HANDLERS: Record<
  Exclude<SiteMapperRequest["siteMapper"], "sites" | "code" | "sourcemaps">,
  Handler
> = {
  operations,
  action: async (site, request) =>
    (await siteMapper(site)).action(required(request.name, "action name"), request.params ?? {}),
  channel: async (site, request) =>
    (await siteMapper(site)).channel(required(request.name, "channel id"), request.params ?? {}),
  watch: (site, request) =>
    watch(site, required(request.operation, "operation"), request.params ?? {}, {
      ...(request.key ? { key: request.key } : {}),
      ...(request.items ? { items: request.items } : {}),
      ...(request.name ? { name: request.name } : {}),
    }),
  "learn-live": (site, request) =>
    learnLive(site, request.har, { approved: request.approved === true }),
  write: (site, request) =>
    writeLive(site, required(request.operation, "operation"), request.params ?? {}),
  undo: (site, request) =>
    undoLive(site, required(request.operation, "operation"), request.params ?? {}),
  rewind: async (site, request) =>
    (await rewindForOperation(site, required(request.operation, "operation"))) ?? null,
  call: async (site, request) => {
    const operation = required(request.operation, "operation");
    const shapeName =
      typeof request.shape === "string" && request.shape.trim()
        ? request.shape.trim()
        : typeof request.options?.shape === "string" && request.options.shape.trim()
          ? request.options.shape.trim()
          : undefined;
    const shape = shapeName ? await prepareShape(site, operation, shapeName) : undefined;
    const result =
      request.readOnly === true
        ? await restrictedRead(site, operation, request.params ?? {})
        : await healingCall(site, operation, request.params ?? {});
    return shape ? projectShape(result, shape.fields) : result;
  },
  heal: (site, request) =>
    withDeadline(
      healOpFromBundle(
        site,
        required(request.operation, "operation"),
        request.params ?? {},
        liveHealDeps,
        { allowWrite: request.options?.allowWrite === true },
      ),
      healDeadlineMs(),
      HEAL_TIMEOUT,
    ),
  export: async (site, request) => exportRows(site, request),
  pace: async (site, request) => pacePreview(site, request),
};

async function pacePreview(site: string, request: SiteMapperRequest): Promise<unknown> {
  const client = await siteMapper(site);
  if (request.params?.clear === true) {
    setBatchRate(client.site);
    return { cleared: true };
  }
  const rate = Number(request.params?.perSecond);
  if (Number.isFinite(rate) && rate > 0) setBatchRate(client.site, rate);
  const calls = Number(request.params?.calls);
  const count = Number.isFinite(calls) && calls >= 0 ? Math.floor(calls) : 0;
  return { note: formatPace(client.site, count), expectedMs: paceExpectedMs(client.site, count) };
}

async function exportRows(site: string, request: SiteMapperRequest): Promise<unknown> {
  const client = await siteMapper(site);
  const params = { ...(request.params ?? {}) };
  const rows = Array.isArray(params.rows) ? params.rows : [];
  delete params.rows;
  const operation = required(request.operation, "operation");
  const result = await client.exportRows(rows, (row) =>
    client.call(operation, rowParams(params, row), { pace: false }),
  );
  return result;
}

function rowParams(shared: Params, row: unknown): Params {
  if (row !== null && typeof row === "object" && !Array.isArray(row))
    return { ...shared, ...(row as Params) };
  return { ...shared, row };
}

export async function handleSiteMapperRequest(request: SiteMapperRequest): Promise<unknown> {
  if (request.siteMapper === "sites") return listSites();
  if (request.siteMapper === "sourcemaps")
    return sourceMaps(
      required(request.url, "url"),
      request.options as Parameters<typeof sourceMaps>[1],
    );
  if (request.siteMapper === "code")
    return code(required(request.url, "url"), request.options as Parameters<typeof code>[1]);
  const handler = HANDLERS[request.siteMapper] as Handler | undefined;
  if (!handler) throw new Error(`siteMapper: unknown request ${String(request.siteMapper)}`);
  const site = siteName(required(request.site, "site"));
  const overrides = parseRestrictionOverrides(request.restrictions);
  if (overrides) applyRestrictionOverrides(site, overrides);
  try {
    return withRestrictionNotices(site, await handler(site, request));
  } catch (error) {
    throw appendRestrictionNotices(site, error);
  }
}
