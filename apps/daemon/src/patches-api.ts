// The dynamic half of the patches mount: two loopback endpoints the daemon's patches server
// answers so a Patch page can refresh its own data at zero model tokens.
//   POST /patches/api/site-call   {site, operation, params} -> mapped read-only operation
//   GET  /patches/api/watchers    ?routineId=&lastN=         -> live watcher history
//
// Site calls reuse the existing site-to-API bridge boosts use (siteMapperRequest "call");
// there is no new HTTP client and no arbitrary URL fetching here. Watchers read the same
// routine + watcher-history store the daemon already writes.
//
// Allowlist rule (never a denylist): a site call runs only when the mapped op is EXPLICITLY
// read-only. Explicit means the op records effect "read", or it is an HTTP GET/HEAD/OPTIONS
// op, AND the shared classifier (operationEffect) agrees the effect is "read". Everything
// else — write, irreversible, unclassified, script/helper, disabled — is refused 403 before
// any runner is touched. An op the site does not have at all is 404.
//
// Fetch Metadata rule: a Patch page is served from this same loopback origin, so its fetch
// sends `Sec-Fetch-Site: same-origin`. Both site-call and watchers REQUIRE exactly that value;
// a missing header (unbound non-browser caller) or any other value is 403. No CORS headers are
// ever sent: same-origin pages need none, and other origins must not be able to read these
// answers. Watchers also require a server-bound RoutineOwnerScope (principal, and optional
// browserId); unbound defaultPatchApiDeps fails closed with 403.
//
// Params are never logged (they can carry filters meant for the user's own sites), and no
// credentials ride in responses: site-call returns the operation's data plus provenance.
import type { IncomingMessage, ServerResponse } from "node:http";
import { operationEffect, readSiteOps, type SiteOp } from "@browserkit/site-mapper";
import { siteMapperRequest } from "./site-browser.js";
import { openChatStore } from "@graft/store";
import type { RoutineOwnerScope, RoutineRecord } from "@graft/domain";
import { scopedWatcherSource } from "./routine-tool.js";

export const PATCH_API_SEGMENT = "api";
// The route segment literal matches PATCH_ROUTE_SEGMENT in patches-server.ts (kept apart so
// neither module imports the other); rename both together.
export const PATCH_SITE_CALL_PATH = "/patches/api/site-call";
export const PATCH_WATCHERS_PATH = "/patches/api/watchers";

const MAX_BODY_BYTES = 256 * 1024;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DEFAULT_LAST_N = 10;
const MAX_LAST_N = 100;

export interface PatchWatcherQuery {
  routineId?: string;
  lastN: number;
}

export interface PatchWatcherView {
  routineId: string;
  title: string;
  enabled: boolean;
  nextDueAt: string | null;
  updatedAt: string;
  /** Latest recorded value per field name, scalar only. */
  latest: Record<string, unknown>;
  history: unknown[];
}

export interface PatchApiDeps {
  /** The site's compiled ops (`api.json`), via the site-mapper. */
  readOps(site: string): Promise<SiteOp[]>;
  /** Runs one mapped operation through the existing site-to-API bridge. Reads only reach here. */
  callSite(site: string, operation: string, params: Record<string, unknown>): Promise<unknown>;
  /** Live watchers with latest values and recent history, from the routine store. */
  watchers(query: PatchWatcherQuery): Promise<PatchWatcherView[]> | PatchWatcherView[];
}

/** Whether the op is explicitly read-only: recorded effect "read", or a GET/HEAD/OPTIONS op. */
export function hasExplicitRead(op: SiteOp): boolean {
  return op.effect === "read" || READ_METHODS.has((op.method ?? "").toUpperCase());
}

/**
 * The refusal for a site call against `op`, or undefined when the call may run. `undefined`
 * op (no such operation on the site) is 404; every other refusal is 403.
 */
export function patchOperationRefusal(
  op: SiteOp | undefined,
): { status: 403 | 404; error: string } | undefined {
  if (!op) return { status: 404, error: "unknown operation for this site" };
  if (op.enabled === false) return { status: 403, error: "operation is disabled" };
  const effect = operationEffect(op);
  if (effect !== "read") return { status: 403, error: `operation is ${effect}, not read-only` };
  if (!hasExplicitRead(op)) return { status: 403, error: "operation is not explicitly read-only" };
  return undefined;
}

/** The Fetch Metadata gate for site-call: only a same-origin page fetch may call. */
export function siteCallOriginOk(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-site"] === "same-origin";
}

/** The Fetch Metadata gate for watchers: only a same-origin page fetch may read. */
export function watchersOriginOk(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-site"] === "same-origin";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("request body must be JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type SiteCallInput = { site: string; operation: string; params: Record<string, unknown> };

/** The parsed+validated site-call body, or the http error to answer with. */
function parseSiteCall(body: unknown): SiteCallInput | { status: number; error: string } {
  const bad = { status: 400, error: "site-call needs {site, operation, params}" } as const;
  if (!isRecord(body)) return bad;
  const site = typeof body.site === "string" ? body.site.trim() : "";
  const operation = typeof body.operation === "string" ? body.operation.trim() : "";
  if (!site || !operation) return bad;
  return { site, operation, params: isRecord(body.params) ? body.params : {} };
}

/** POST /patches/api/site-call. The caller has already passed the loopback Host guard. */
export async function handlePatchSiteCall(
  deps: PatchApiDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== "POST") return sendJson(res, 405, { error: "site-call is POST only" });
  if (!siteCallOriginOk(req))
    return sendJson(res, 403, { error: "site-call requires a same-origin page fetch" });
  let body: unknown;
  try {
    body = await readBody(req);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 400;
    return sendJson(res, status, {
      error: error instanceof Error ? error.message : "bad request",
    });
  }
  const input = parseSiteCall(body);
  if ("error" in input) return sendJson(res, input.status, { error: input.error });
  const { site, operation, params } = input;
  const ops = await deps.readOps(site).catch(() => []);
  const refusal = patchOperationRefusal(ops.find((op) => op.id === operation));
  if (refusal) return sendJson(res, refusal.status, { error: refusal.error });
  const started = Date.now();
  let data: unknown;
  try {
    data = await deps.callSite(site, operation, params);
  } catch {
    return sendJson(res, 502, { error: "site call failed" });
  }
  return sendJson(res, 200, {
    data,
    provenance: { site, operation, effect: "read", latencyMs: Date.now() - started },
  });
}

/** GET /patches/api/watchers?routineId=&lastN=. The caller has passed the loopback guard. */
export async function handlePatchWatchers(
  deps: PatchApiDeps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return sendJson(res, 405, { error: "watchers is GET only" });
  if (!watchersOriginOk(req))
    return sendJson(res, 403, { error: "watchers is for same-origin pages only" });
  const routineId = url.searchParams.get("routineId")?.trim() || undefined;
  const rawLastN = Number(url.searchParams.get("lastN"));
  const lastN =
    Number.isInteger(rawLastN) && rawLastN > 0 ? Math.min(rawLastN, MAX_LAST_N) : DEFAULT_LAST_N;
  let watchers: PatchWatcherView[];
  try {
    watchers = await deps.watchers(routineId ? { routineId, lastN } : { lastN });
  } catch (error) {
    if ((error as { status?: number }).status === 403) {
      return sendJson(res, 403, {
        error: error instanceof Error ? error.message : "watchers access refused",
      });
    }
    throw error;
  }
  return sendJson(res, 200, { watchers });
}

function latestByField(points: Array<Record<string, unknown>>): Record<string, unknown> {
  const latest: Record<string, unknown> = {};
  for (const point of points) {
    // Points arrive oldest first within the window, so the last write per field wins.
    latest[String(point.field)] =
      point.valueNum ?? point.valueText ?? (point.error ? { error: point.error } : null);
  }
  return latest;
}

function watcherView(
  routine: RoutineRecord,
  points: Array<Record<string, unknown>>,
): PatchWatcherView {
  return {
    routineId: routine.routineId,
    title: routine.title,
    enabled: routine.enabled,
    nextDueAt: routine.nextDueAt,
    updatedAt: routine.updatedAt,
    latest: latestByField(points),
    history: points,
  };
}

function normalizeWatcherOwner(
  owner: RoutineOwnerScope | undefined,
): RoutineOwnerScope | undefined {
  if (!owner) return undefined;
  const principal = typeof owner.principal === "string" ? owner.principal.trim() : "";
  if (!principal) return undefined;
  const browserId =
    typeof owner.browserId === "string" && owner.browserId.trim()
      ? owner.browserId.trim()
      : undefined;
  const legacyOrigin =
    (principal === "mcp:local" && owner.legacyOrigin === "mcp") ||
    (principal === "cli:local" && owner.legacyOrigin === "cli")
      ? owner.legacyOrigin
      : undefined;
  return {
    principal,
    ...(legacyOrigin ? { legacyOrigin } : {}),
    ...(browserId ? { browserId } : {}),
  };
}

export interface DefaultPatchApiOptions {
  /** Trusted server-side owner/profile scope for watcher reads. Unbound requests fail closed. */
  watcherOwner?: RoutineOwnerScope;
}

/** The production deps: compiled site ops, the boosts site-to-API bridge, the routine store. */
export function defaultPatchApiDeps(
  dataDirectory: string,
  options?: DefaultPatchApiOptions,
): PatchApiDeps {
  const owner = normalizeWatcherOwner(options?.watcherOwner);
  let store: ReturnType<typeof openChatStore> | undefined;
  const routineStore = () => (store ??= openChatStore(dataDirectory));
  return {
    readOps: async (site) => (await readSiteOps(site)).ops,
    callSite: (site, operation, params) => {
      // The same bridge a Boost's sb.api uses (companion-requests): the call runs in a page
      // through siteMapper.call, attributed by owner name. Only allowlisted reads reach here.
      const pending = siteMapperRequest("site-boosts", {
        siteMapper: "call",
        site,
        operation,
        params,
      });
      if (!pending) throw new Error("site call bridge unavailable");
      return pending;
    },
    watchers: ({ routineId, lastN }) => {
      if (!owner) {
        throw Object.assign(new Error("watchers require a bound owner scope"), { status: 403 });
      }
      const opened = routineStore();
      const lookup = scopedWatcherSource(opened, owner);
      const routines = routineId
        ? (() => {
            const routine = lookup.getRoutine(routineId);
            return routine && !routine.deletedAt ? [routine] : [];
          })()
        : lookup
            .listRoutines()
            .filter((routine) => !routine.deletedAt)
            .slice(0, 100);
      return routines.map((routine) => {
        const result = opened.watcherHistory.history({ watcherId: routine.routineId, lastN });
        const points =
          result.kind === "points"
            ? (result.points as unknown as Array<Record<string, unknown>>)
            : [];
        return watcherView(routine, points);
      });
    },
  };
}
