// Core requests for the audit's remote-targeting surface: truthful observed site-account facts,
// the unified HumanRequest action lifecycle, daemon-owned Patches/Triggers and the selected
// daemon's mapped-site registry. Every request is explicit: nothing here silently reads the
// controller's local files.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CoreApprovalsRequestSchema,
  CoreApprovalsResultSchema,
  CorePatchesRequestSchema,
  CorePatchesResultSchema,
  CoreSiteAccountRequestSchema,
  CoreSiteAccountResultSchema,
  CoreSitesRequestSchema,
  CoreSitesResultSchema,
  CoreTriggersRequestSchema,
  CoreTriggersResultSchema,
  scrubSecretText,
} from "@graft/protocol";
import { createTrigger, deleteTrigger, loadTriggers } from "@graft/location";
import { listSites } from "@browserkit/tools/site-to-api";
import { WebSocket } from "ws";
import { approvalRows, performApprovalAction, type ApprovalsDeps } from "./approvals.js";
import type { BrowserControlService } from "./browser-control-service.js";
import { observeSiteAccount } from "./site-account-observer.js";

const PATCH_SLUG = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

function send(socket: WebSocket, body: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(body));
}

function errorText(error: unknown): string {
  return scrubSecretText(error instanceof Error ? error.message : String(error)).slice(0, 2000);
}

export function handleCoreSiteAccount(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  directory: string,
): boolean {
  const parsed = CoreSiteAccountRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId, site, account, profile, tabId } = parsed.data;
  void observeSiteAccount(browser, directory, {
    site,
    ...(account ? { account } : {}),
    ...(tabId === undefined ? {} : { tabId }),
    ...(profile ? { profile } : {}),
  }).then(
    (observed) =>
      send(
        socket,
        CoreSiteAccountResultSchema.parse({
          kind: "core.site-account.result",
          requestId,
          ok: true,
          site,
          ...(account ? { account } : {}),
          observed,
        }),
      ),
    (error: unknown) =>
      send(
        socket,
        CoreSiteAccountResultSchema.parse({
          kind: "core.site-account.result",
          requestId,
          ok: false,
          site,
          ...(account ? { account } : {}),
          error: errorText(error),
        }),
      ),
  );
  return true;
}

export type CoreApprovalDeps = ApprovalsDeps;

export function handleCoreApprovals(
  socket: WebSocket,
  candidate: unknown,
  deps: CoreApprovalDeps | undefined,
): boolean {
  const parsed = CoreApprovalsRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId, action, id } = parsed.data;
  if (!deps) {
    send(
      socket,
      CoreApprovalsResultSchema.parse({
        kind: "core.approvals.result",
        requestId,
        ok: false,
        action,
        error: "the waiting list is not running in this daemon",
      }),
    );
    return true;
  }
  const now = deps.now ?? Date.now;
  void (async () => {
    try {
      if (action === "url") {
        if (!deps.approvalsUrl)
          throw new Error("the approvals inbox is not running in this daemon");
        return send(
          socket,
          CoreApprovalsResultSchema.parse({
            kind: "core.approvals.result",
            requestId,
            ok: true,
            action,
            result: { url: deps.approvalsUrl },
          }),
        );
      }
      if (action === "state") {
        deps.waiting.sync();
        const entries = approvalRows(deps.waiting.queue.list(), now(), deps.viewer, deps.directory);
        return send(
          socket,
          CoreApprovalsResultSchema.parse({
            kind: "core.approvals.result",
            requestId,
            ok: true,
            action,
            entries,
            count: entries.length,
          }),
        );
      }
      if (!id) throw new Error(`NOT_WAITING: ${action} needs a request id`);
      const outcome = await performApprovalAction(deps, id, action, now());
      deps.waiting.sync();
      const entries = approvalRows(deps.waiting.queue.list(), now(), deps.viewer, deps.directory);
      send(
        socket,
        CoreApprovalsResultSchema.parse({
          kind: "core.approvals.result",
          requestId,
          ok: true,
          action,
          entries,
          count: entries.length,
          result: outcome,
        }),
      );
    } catch (error) {
      send(
        socket,
        CoreApprovalsResultSchema.parse({
          kind: "core.approvals.result",
          requestId,
          ok: false,
          action,
          error: errorText(error),
        }),
      );
    }
  })();
  return true;
}

interface PatchesConnection {
  url?: string;
  origin?: string;
}

async function patchesConnection(directory: string): Promise<PatchesConnection> {
  try {
    const parsed = JSON.parse(
      await readFile(join(directory, "patches-connection.json"), "utf8"),
    ) as Record<string, unknown>;
    return {
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      ...(typeof parsed.origin === "string" ? { origin: parsed.origin } : {}),
    };
  } catch {
    return {};
  }
}

export async function daemonPatchSlugs(directory: string): Promise<string[]> {
  const root = join(directory, "patches");
  const names = await readdir(root).catch(() => [] as string[]);
  const slugs: string[] = [];
  for (const name of names.sort()) {
    if (!PATCH_SLUG.test(name)) continue;
    const info = await stat(join(root, name, "index.html")).catch(() => undefined);
    if (info?.isFile()) slugs.push(name);
  }
  return slugs;
}

export function handleCorePatches(
  socket: WebSocket,
  candidate: unknown,
  directory: string,
): boolean {
  const parsed = CorePatchesRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId, action, slug } = parsed.data;
  void (async () => {
    try {
      const connection = await patchesConnection(directory);
      const base = connection.url ?? connection.origin;
      if (!base)
        throw new Error(
          "Patches is not running on the selected host (no patches connection file).",
        );
      const origin = connection.origin ?? new URL(base).origin;
      if (action === "url")
        return send(
          socket,
          CorePatchesResultSchema.parse({
            kind: "core.patches.result",
            requestId,
            ok: true,
            url: base,
            origin,
          }),
        );
      if (action === "open") {
        if (!slug || !PATCH_SLUG.test(slug)) throw new Error("Usage: graft patches open <slug>");
        return send(
          socket,
          CorePatchesResultSchema.parse({
            kind: "core.patches.result",
            requestId,
            ok: true,
            url: base,
            origin,
            slug,
            patches: [{ slug, url: `${origin}/patches/${encodeURIComponent(slug)}/` }],
          }),
        );
      }
      const slugs = await daemonPatchSlugs(directory);
      send(
        socket,
        CorePatchesResultSchema.parse({
          kind: "core.patches.result",
          requestId,
          ok: true,
          url: base,
          origin,
          patches: slugs.map((name) => ({
            slug: name,
            url: `${origin}/patches/${encodeURIComponent(name)}/`,
          })),
        }),
      );
    } catch (error) {
      send(
        socket,
        CorePatchesResultSchema.parse({
          kind: "core.patches.result",
          requestId,
          ok: false,
          error: errorText(error),
        }),
      );
    }
  })();
  return true;
}

export function handleCoreTriggers(
  socket: WebSocket,
  candidate: unknown,
  directory: string,
): boolean {
  const parsed = CoreTriggersRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId, action } = parsed.data;
  void (async () => {
    try {
      if (action === "list") {
        const triggers = await loadTriggers(directory);
        return send(
          socket,
          CoreTriggersResultSchema.parse({
            kind: "core.triggers.result",
            requestId,
            ok: true,
            triggers,
          }),
        );
      }
      if (action === "delete") {
        if (!parsed.data.id) throw new Error("Usage: graft trigger delete <id>");
        const removed = await deleteTrigger(parsed.data.id, directory);
        return send(
          socket,
          CoreTriggersResultSchema.parse({
            kind: "core.triggers.result",
            requestId,
            ok: removed,
            removed,
            ...(removed ? {} : { error: `No trigger ${parsed.data.id}.` }),
          }),
        );
      }
      if (!parsed.data.on)
        throw new Error("Usage: graft trigger create --on <kind> --match <pattern>");
      const trigger = await createTrigger(
        {
          on: parsed.data.on,
          match: parsed.data.match ?? "",
          ...(parsed.data.run ? { run: parsed.data.run } : {}),
          ...(parsed.data.webhook ? { webhook: parsed.data.webhook } : {}),
        },
        directory,
      );
      send(
        socket,
        CoreTriggersResultSchema.parse({
          kind: "core.triggers.result",
          requestId,
          ok: true,
          trigger,
        }),
      );
    } catch (error) {
      send(
        socket,
        CoreTriggersResultSchema.parse({
          kind: "core.triggers.result",
          requestId,
          ok: false,
          error: errorText(error),
        }),
      );
    }
  })();
  return true;
}

export function handleCoreSites(socket: WebSocket, candidate: unknown): boolean {
  const parsed = CoreSitesRequestSchema.safeParse(candidate);
  if (!parsed.success) return false;
  const { requestId } = parsed.data;
  void listSites().then(
    (sites) =>
      send(
        socket,
        CoreSitesResultSchema.parse({
          kind: "core.sites.result",
          requestId,
          ok: true,
          sites,
        }),
      ),
    (error: unknown) =>
      send(
        socket,
        CoreSitesResultSchema.parse({
          kind: "core.sites.result",
          requestId,
          ok: false,
          error: errorText(error),
        }),
      ),
  );
  return true;
}
