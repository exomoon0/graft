import type { IncomingMessage, ServerResponse } from "node:http";
import type { PatchAppOwnerContext, PatchAppUninstallMode } from "@graft/domain";
import { PatchAppError, type UpsertPatchAppItemInput } from "@graft/store";
import type { PatchAppsRuntime } from "./patch-apps-runtime.js";

export const PATCH_APPS_API_PREFIX = "/patches/api/apps";
const MAX_BODY_BYTES = 512 * 1024;

export interface PatchAppsApiDeps {
  runtime: PatchAppsRuntime;
  /** Trusted server-side owner/profile resolver. Unbound requests fail closed with 403. */
  resolveOwner(req: IncomingMessage): PatchAppOwnerContext | undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new PatchAppError(400, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new PatchAppError(400, "request body must be a JSON object"));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        reject(new PatchAppError(400, "request body must be valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseAccount(req: IncomingMessage, body?: Record<string, unknown>): string | undefined {
  return optionalString(req.headers["x-graft-account"]) ?? optionalString(body?.account);
}

function optionalRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function parseItemInput(body: Record<string, unknown>, account: string): UpsertPatchAppItemInput {
  return {
    entity: optionalString(body.entity) ?? "",
    key: optionalString(body.key) ?? "",
    title: optionalString(body.title) ?? "",
    account,
    site: optionalString(body.site) ?? "",
    operation: optionalString(body.operation) ?? "",
    params: optionalRecord(body.params),
    condition: typeof body.condition === "string" ? body.condition : null,
    sourceUrl: typeof body.sourceUrl === "string" ? body.sourceUrl : null,
    paused: body.paused === true,
    intervalMs: optionalNumber(body.intervalMs),
    expectedRevision: optionalNumber(body.expectedRevision),
  };
}

function parseSinceRevision(url: URL): number | undefined {
  const raw = url.searchParams.get("sinceRevision");
  if (raw === null) return undefined;
  const num = Number(raw);
  return Number.isInteger(num) ? num : undefined;
}

type PostHandler = (
  runtime: PatchAppsRuntime,
  owner: PatchAppOwnerContext,
  instanceId: string,
  req: IncomingMessage,
  body: Record<string, unknown>,
) => Promise<{ status: number; data: unknown }> | { status: number; data: unknown };

const POST_HANDLERS = new Map<string, PostHandler>([
  [
    "items",
    (runtime, owner, id, req, body) => {
      const account = parseAccount(req, body) ?? "";
      const effOwner = owner.account || !account ? owner : { ...owner, account };
      return { status: 200, data: runtime.upsertItem(effOwner, id, parseItemInput(body, account)) };
    },
  ],
  [
    "refresh",
    async (runtime, owner, id, req, body) => {
      const acct = parseAccount(req, body);
      const effOwner = acct ? { ...owner, account: acct } : owner;
      return { status: 200, data: await runtime.refresh(effOwner, id, optionalString(body.key)) };
    },
  ],
  [
    "pause",
    (runtime, owner, id, _req, body) => ({
      status: 200,
      data: { instance: runtime.pause(owner, id, optionalString(body.key)) },
    }),
  ],
  [
    "resume",
    (runtime, owner, id, _req, body) => ({
      status: 200,
      data: { instance: runtime.resume(owner, id, optionalString(body.key)) },
    }),
  ],
  [
    "upgrade",
    (runtime, owner, id, _req, body) => ({
      status: 200,
      data: { instance: runtime.upgrade(owner, id, body.manifest ?? body) },
    }),
  ],
  [
    "rollback",
    (runtime, owner, id, _req, body) => {
      const rev = optionalNumber(body.targetRevision);
      return {
        status: 200,
        data: {
          instance: runtime.rollback(
            owner,
            id,
            rev !== undefined && Number.isInteger(rev) ? rev : undefined,
          ),
        },
      };
    },
  ],
  [
    "revoke",
    (runtime, owner, id) => ({ status: 200, data: { instance: runtime.revoke(owner, id) } }),
  ],
  [
    "uninstall",
    (runtime, owner, id, _req, body) => ({
      status: 200,
      data: runtime.uninstall(owner, id, body.mode as PatchAppUninstallMode),
    }),
  ],
]);

async function handlePostAction(
  runtime: PatchAppsRuntime,
  owner: PatchAppOwnerContext,
  instanceId: string,
  action: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const handler = POST_HANDLERS.get(action);
  if (!handler) return sendJson(res, 404, { error: "unknown patch app route" });
  const body = await readJsonBody(req);
  const result = await handler(runtime, owner, instanceId, req, body);
  sendJson(res, result.status, result.data);
}

export function isPatchAppsApiPath(pathname: string): boolean {
  return pathname === PATCH_APPS_API_PREFIX || pathname.startsWith(`${PATCH_APPS_API_PREFIX}/`);
}

async function routeInstanceRequest(
  runtime: PatchAppsRuntime,
  owner: PatchAppOwnerContext,
  segments: string[],
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const [instanceId, action, itemKey] = segments;
  if (!instanceId || !action) return sendJson(res, 404, { error: "not found" });
  const method = req.method ?? "GET";
  if (action === "state" && method === "GET") {
    return sendJson(res, 200, runtime.readState(owner, instanceId, parseSinceRevision(url)));
  }
  if (action === "items" && itemKey && method === "DELETE") {
    return sendJson(
      res,
      200,
      runtime.deleteItem(
        owner,
        instanceId,
        url.searchParams.get("entity") ?? "watched_item",
        itemKey,
      ),
    );
  }
  if (method === "POST") return handlePostAction(runtime, owner, instanceId, action, req, res);
  sendJson(res, 404, { error: "unknown patch app route" });
}

async function routePatchApp(
  runtime: PatchAppsRuntime,
  owner: PatchAppOwnerContext,
  segments: string[],
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (segments.length === 0 && req.method === "GET") {
    return sendJson(res, 200, { apps: runtime.list(owner) });
  }
  if (segments.length === 1 && segments[0] === "install" && req.method === "POST") {
    const body = await readJsonBody(req);
    return sendJson(res, 201, {
      instance: runtime.install(owner, body.manifest ?? body, optionalString(body.instanceId)),
    });
  }
  return routeInstanceRequest(runtime, owner, segments, req, res, url);
}

export async function handlePatchAppsApi(
  deps: PatchAppsApiDeps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.headers["sec-fetch-site"] !== "same-origin") {
    return sendJson(res, 403, { error: "patch apps api requires a same-origin page fetch" });
  }
  const owner = deps.resolveOwner(req);
  if (!owner?.ownerPrincipal || !owner.profileId) {
    return sendJson(res, 403, { error: "patch apps require a bound owner/profile scope" });
  }
  const tail = url.pathname.slice(PATCH_APPS_API_PREFIX.length).replace(/^\/+/, "");
  const segments = tail ? tail.split("/").map(decodeURIComponent) : [];
  try {
    await routePatchApp(deps.runtime, owner, segments, req, res, url);
  } catch (error) {
    if (error instanceof PatchAppError)
      return sendJson(res, error.status, { error: error.message });
    sendJson(res, 500, { error: error instanceof Error ? error.message : "internal error" });
  }
}
