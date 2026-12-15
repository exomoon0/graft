// The mapped read-only operations behind `graft stream --op` and `graft sql sync`: the site's
// model says which operations exist and what each does, and only reads are ever called here.
// Loaded lazily (the site-to-api module costs most of a second); the daemon host must already
// be installed (cli-main does that) so calls reach the user's Chrome through the daemon bridge.

export interface MappedOperation {
  id: string;
  method?: string;
  path?: string;
  role?: string;
  kind?: string;
  effect?: unknown;
  summary?: string;
}

type SiteApiModule = typeof import("@browserkit/tools/site-to-api");
type SiteApi = Awaited<ReturnType<SiteApiModule["siteMapper"]>>;

let apiModule: Promise<typeof import("@browserkit/tools/site-to-api")> | undefined;

function loadApi(): Promise<typeof import("@browserkit/tools/site-to-api")> {
  apiModule ??= import("@browserkit/tools/site-to-api");
  return apiModule;
}

/** The host part of a site argument: a URL becomes its hostname, a bare host stays as written. */
export function siteHost(site: string): string {
  const trimmed = site.trim();
  try {
    return new URL(trimmed).hostname || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] ?? trimmed;
  }
}

/** Every operation of a mapped site, or an honest error when the site was never mapped. */
export async function listMappedOperations(site: string): Promise<MappedOperation[]> {
  const { loadCurrentModel } = await loadApi();
  const model = await loadCurrentModel(siteHost(site));
  if (!model)
    throw new Error(
      `${siteHost(site)} is not mapped yet. Map it first: graft map ${siteHost(site)}`,
    );
  return model.operations;
}

/** The operations of a site that only read: the only ones stream/sync may call. */
export async function listReadOperations(site: string): Promise<string[]> {
  const { operationEffect } = await loadApi();
  const operations = await listMappedOperations(site);
  return operations.filter((op) => operationEffect(op) === "read").map((op) => op.id);
}

/** Refuses an operation that is unknown or not a read, before anything is called. */
export async function assertReadOperation(site: string, operation: string): Promise<void> {
  const { operationEffect } = await loadApi();
  const operations = await listMappedOperations(site);
  const found = operations.find((op) => op.id === operation);
  if (!found)
    throw new Error(
      `${siteHost(site)} has no operation ${operation}. See its operations: graft ops ${siteHost(site)}`,
    );
  if (operationEffect(found) !== "read")
    throw new Error(
      `${operation} on ${siteHost(site)} is not a read operation; graft stream and graft sql sync only call reads`,
    );
}

/** Calls one mapped operation the way `graft call` does (page endpoint or API call, no model). */
export async function callMappedOperation(
  site: string,
  operation: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const { siteMapper } = await loadApi();
  const api: SiteApi = await siteMapper(siteHost(site));
  if (api.pageEndpoint(operation))
    return api.fetchPage(operation, params as Record<string, string>);
  return api.call(operation, params);
}
