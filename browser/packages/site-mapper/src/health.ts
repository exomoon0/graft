import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifySiteFailure, mappedRouteHealth } from "./drift-guard.js";
import { detectChallenge, pageSnapshot } from "./challenge.js";
import { isRateLimited } from "./runtime/limits.js";
import { breakingChanges, responseChanges } from "./diff.js";
import { RecordingSession } from "./record.js";
import { appendEvent, listFlows, siteDir, siteName } from "./registry.js";
import type { Bridge } from "./runtime/bridge.js";
import { SET, type Params } from "./runtime/request.js";
import {
  siteMapper,
  WriteThroughApi,
  type SiteMapperOptions,
  type SiteClient,
} from "./runtime/site-mapper.js";
import type { Operation } from "./types.js";
import { SECRET_QUERY_PARAM } from "./request-words.js";
import { rebuild, saveRecording } from "./workflow.js";

// Self-repair: probes replay recorded requests and compare the answers to the stored schemas.
// Broken or drifted operations get their flow re-recorded (replaying its saved steps) and the
// API rebuilt as a new version. Results go to health.json and the events file.

export interface HealthResult {
  id: string;
  /** `challenged` is a bot wall, not a change: there is nothing to repair, the site refused the caller. */
  status:
    | "ok"
    | "drift"
    | "broken"
    | "signed-out"
    | "challenged"
    | "site_unavailable"
    | "stale"
    | "origin-changed"
    | "skipped";
  httpStatus?: number;
  requiresRouteReview?: boolean;
  changes?: string[];
  error?: string;
}

export interface HealthReport {
  site: string;
  checkedAt: string;
  modelGeneratedAt?: string;
  results: HealthResult[];
}

function pointerKey(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

function sampleBody(
  operation: Operation,
  raw: string | undefined,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const mime = operation.requestBody?.mime ?? "";
  if (operation.requestBody?.form || /x-www-form-urlencoded/i.test(mime))
    return Object.fromEntries(new URLSearchParams(raw));
  if (/multipart\/form-data/i.test(mime)) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function pathSampleParams(operation: Operation): Params {
  const params: Params = {};
  for (const param of operation.params) {
    if (param.in === "path" && param.examples?.[0] !== undefined)
      params[param.name] = param.examples[param.examples.length - 1];
  }
  return params;
}

function querySampleParams(sample: Operation["samples"][number] | undefined): Params {
  const sets: Params = {};
  if (sample)
    for (const [key, value] of new URL(sample.url).searchParams)
      if (!SECRET_QUERY_PARAM.test(key)) sets[`query:${key}`] = value;
  return sets;
}

function graphqlVariablesOf(
  operation: Operation,
  sample: Operation["samples"][number] | undefined,
  body: Record<string, unknown> | undefined,
): unknown {
  if (body && body.variables && typeof body.variables === "object") return body.variables;
  if (!sample || operation.method !== "GET") return undefined;
  const raw = new URL(sample.url).searchParams.get("variables");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function addSampleBody(
  operation: Operation,
  sample: Operation["samples"][number],
  params: Params,
  sets: Params,
): void {
  const body = sampleBody(operation, sample.requestBody);
  if (operation.kind === "graphql") {
    const variables = graphqlVariablesOf(operation, sample, body);
    if (variables !== undefined) params.variables = variables;
    return;
  }
  if (operation.kind === "jsonrpc") {
    if (body && body.params && typeof body.params === "object" && !Array.isArray(body.params))
      params.params = body.params;
    return;
  }
  if (body) {
    for (const [key, value] of Object.entries(body)) sets[`body:/${pointerKey(key)}`] = value;
  }
}

/** The parameters of an operation's last recorded call, so a probe asks exactly that again. */
export function sampleParams(operation: Operation): Params {
  const sample = operation.samples[operation.samples.length - 1];
  const params = pathSampleParams(operation);
  const sets = querySampleParams(sample);
  if (sample) addSampleBody(operation, sample, params, sets);
  return { ...params, [SET]: sets };
}

function safe(operation: Operation, includeActions: boolean): boolean {
  return includeActions || operation.role === "read";
}

function compare(
  client: SiteClient,
  operation: Operation,
  status: number,
  json: unknown,
): HealthResult {
  const changes = responseChanges(client.model, operation, json);
  return {
    id: operation.id,
    status: breakingChanges(changes) ? "drift" : "ok",
    httpStatus: status,
    ...(changes.length ? { changes } : {}),
  };
}

/** An outage or throttle page is the site being down, never a broken tool: no repair runs. */
function unavailable(
  id: string,
  status: number,
  response: { text?: string; headers?: Record<string, string> },
): HealthResult | undefined {
  const verdict = classifySiteFailure({
    httpStatus: status,
    ...(response.text !== undefined ? { body: response.text } : {}),
    ...(response.headers ? { headers: response.headers } : {}),
  });
  if (verdict.kind !== "site_unavailable" || status < 400) return undefined;
  return { id, status: "site_unavailable", httpStatus: status, error: verdict.reason };
}

function summarizeProbe(
  client: SiteClient,
  operation: Operation,
  response: Awaited<ReturnType<SiteClient["request"]>>,
): HealthResult {
  const status = response.status;
  const outage = unavailable(operation.id, status, response);
  if (outage) return outage;
  const route =
    operation.role === "read"
      ? mappedRouteHealth(
          operation.samples.at(-1)?.url,
          "url" in response && typeof response.url === "string" ? response.url : undefined,
          status,
        )
      : undefined;
  if (route)
    return {
      id: operation.id,
      status: route,
      httpStatus: status,
      error:
        route === "stale"
          ? "The recorded read returned 410; revalidate the mapping before reusing it"
          : "The recorded read moved to a different origin; review or remap it explicitly",
    };
  if (status === 401 || status === 403)
    return { id: operation.id, status: "signed-out", httpStatus: status };
  if (status >= 400 || status === 0)
    return { id: operation.id, status: "broken", httpStatus: status };
  return compare(client, operation, status, response.json);
}

async function probe(client: SiteClient, operation: Operation): Promise<HealthResult> {
  try {
    const response = await client.request(operation.id, sampleParams(operation), 0, true);
    const status = response.status;
    const challenge = detectChallenge(
      response,
      pageSnapshot(operation.samples.at(-1)?.responseBody),
    );
    if (challenge)
      return {
        id: operation.id,
        status: "challenged",
        httpStatus: status,
        error: `SITE_BLOCKED: ${challenge.vendor} bot wall (${challenge.evidence}): use the site in a tab, then probe again`,
      };
    if (isRateLimited(response))
      return {
        id: operation.id,
        status: "skipped",
        httpStatus: status,
        error: "rate limited; not a site change",
      };
    return summarizeProbe(client, operation, response);
  } catch (error) {
    if (error instanceof WriteThroughApi)
      return { id: operation.id, status: "skipped", error: error.message };
    return {
      id: operation.id,
      status: "broken",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface CheckOptions extends SiteMapperOptions {
  includeActions?: boolean;
  operations?: string[];
}

export async function checkHealth(site: string, options: CheckOptions = {}): Promise<HealthReport> {
  const client = await siteMapper(site, options);
  const results: HealthResult[] = [];
  for (const operation of client.operations) {
    if (options.operations && !options.operations.includes(operation.id)) continue;
    if (!safe(operation, options.includeActions ?? false)) {
      results.push({ id: operation.id, status: "skipped" });
      continue;
    }
    results.push(await probe(client, operation));
  }
  const sameModel = await readHealth(client.site);
  // A check of one operation must not quietly re-enable other stale mappings.
  const checked = new Set(results.map((result) => result.id));
  const sameRevision =
    sameModel?.modelGeneratedAt === client.model.generatedAt ? sameModel.results : [];
  const prior = sameRevision.filter((result) => !checked.has(result.id));
  const persisted = results.map((result) => {
    const last = sameRevision.find((row) => row.id === result.id);
    const review =
      last?.requiresRouteReview || last?.status === "stale" || last?.status === "origin-changed";
    return review && result.status !== "ok" ? { ...result, requiresRouteReview: true } : result;
  });
  const report: HealthReport = {
    site: client.site,
    checkedAt: new Date().toISOString(),
    modelGeneratedAt: client.model.generatedAt,
    results: [...prior, ...persisted],
  };
  await writeFile(join(siteDir(client.site), "health.json"), JSON.stringify(report, null, 2));
  const counts = Object.fromEntries(
    [
      "ok",
      "drift",
      "broken",
      "signed-out",
      "challenged",
      "site_unavailable",
      "stale",
      "origin-changed",
      "skipped",
    ].map((status) => [status, results.filter((r) => r.status === status).length]),
  );
  await appendEvent(client.site, {
    type: "health",
    counts,
    failing: results.filter((r) => r.status === "drift" || r.status === "broken").map((r) => r.id),
    challenged: results.filter((r) => r.status === "challenged").map((r) => r.id),
    unavailable: results.filter((r) => r.status === "site_unavailable").map((r) => r.id),
    review: results
      .filter((r) => r.status === "stale" || r.status === "origin-changed")
      .map((r) => r.id),
  });
  return { ...report, results };
}

export async function readHealth(site: string): Promise<HealthReport | undefined> {
  try {
    return JSON.parse(await readFile(join(siteDir(site), "health.json"), "utf8")) as HealthReport;
  } catch {
    return undefined;
  }
}

export interface RepairOptions extends CheckOptions {
  bridge?: () => Promise<Bridge>;
  /** Wait this long on each page for the site's own requests. Default 6 s. */
  settleMs?: number;
}

interface RepairTarget {
  startUrl: string;
  steps?: string[];
  description?: string;
}

/** The flows behind the failing operations: where each starts and the steps that repeat it. */
async function repairTargets(client: SiteClient, failing: string[]): Promise<RepairTarget[]> {
  const flows = await listFlows(client.site);
  const targets = new Map<string, RepairTarget>();
  for (const operation of client.operations.filter((op) => failing.includes(op.id))) {
    const flow = flows.find(
      (item) => operation.sources.includes(item.meta.name) && item.meta.startUrl,
    );
    const startUrl = flow?.meta.startUrl ?? operation.pageUrls[0] ?? client.home(operation);
    targets.set(startUrl + (flow?.meta.name ?? ""), {
      startUrl,
      ...(flow?.meta.steps ? { steps: flow.meta.steps } : {}),
      ...(flow?.meta.description ? { description: flow.meta.description } : {}),
    });
  }
  return [...targets.values()];
}

async function rerecord(
  site: string,
  target: RepairTarget,
  options: RepairOptions,
): Promise<string> {
  const session = await RecordingSession.start({
    url: target.startUrl,
    foreground: false,
    ...(options.bridge ? { bridge: options.bridge } : {}),
  });
  try {
    await session.run(`await new Promise((r) => setTimeout(r, ${options.settleMs ?? 6000}));`);
    for (const step of target.steps ?? []) await session.run(step).catch(() => undefined);
  } finally {
    const recording = await session.stop();
    const { startUrl, ...meta } = target;
    void startUrl;
    await saveRecording(site, recording, { name: `repair-${Date.now()}`, ...meta });
  }
  return target.startUrl;
}

/** Re-records the flows behind failing operations, rebuilds, and checks them again. */
export async function repair(
  site: string,
  failing: string[],
  options: RepairOptions = {},
): Promise<{ rerecorded: string[]; after: HealthReport }> {
  const name = siteName(site);
  const client = await siteMapper(name, options);
  const previous = await readHealth(name);
  const needsReview = new Set(
    previous?.modelGeneratedAt === client.model.generatedAt
      ? previous.results
          .filter(
            (result) =>
              result.requiresRouteReview ||
              result.status === "stale" ||
              result.status === "origin-changed",
          )
          .map((result) => result.id)
      : [],
  );
  if (failing.some((id) => needsReview.has(id)))
    throw new Error(
      "MAPPED_ROUTE_REVIEW: explicitly revalidate retired or moved routes before repair",
    );
  const rerecorded: string[] = [];
  for (const target of await repairTargets(client, failing))
    rerecorded.push(await rerecord(name, target, options));
  const rebuilt = await rebuild(name);
  await appendEvent(name, { type: "repair", operations: failing, version: rebuilt.version });
  const after = await checkHealth(name, { ...options, operations: failing });
  return { rerecorded, after };
}
