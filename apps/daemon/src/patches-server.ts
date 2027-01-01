// Patches: the daemon serves the patches directory at `GET /patches/<slug>/...` on its own
// loopback HTTP origin (the live-view / approvals pattern: bind 127.0.0.1, Host guard, no
// non-loopback interface), plus the dynamic api in patches-api.ts on the same origin. An agent
// composes a page there in plain HTML/JS; a page refreshes mapped reads through that api at
// zero model tokens, and anything else by re-running the collector that generated it. No
// directory listing, no dotfiles. A top-level GET navigation to a static page is served even
// when the browser marks it cross-site (a programmatic tab open does); the navigation
// allowance never applies to the api routes, and the guard stays strict for every other mode,
// method and host.
//
// Slug rule (one anchored regex, reject don't sanitise): 1-64 chars, lowercase alphanumerics
// plus `-`/`_`, must start and end alphanumeric:
//   /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/
// Traversal rule: every path segment is percent-decoded first; a segment decoding to contain
// `/`, `\` or NUL, or equal to `.`/`..`, or starting with `.`, is refused. The decoded segments
// are then resolved against `<patchesRoot>/<slug>` and the lexical result must stay inside that
// slug directory; finally the realpath of the slug directory must stay inside the realpath of
// the patches root, and the realpath of the served file inside the slug directory's realpath, so
// a symlink cannot escape either boundary. Anything outside that rule is a 404 (400 only for a
// syntactically invalid slug).
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import type { RoutineOwnerScope } from "@graft/domain";
import { loopbackHosts, loopbackRefusal } from "./loopback-guard.js";
import {
  PATCH_SITE_CALL_PATH,
  PATCH_WATCHERS_PATH,
  defaultPatchApiDeps,
  handlePatchSiteCall,
  handlePatchWatchers,
  type PatchApiDeps,
} from "./patches-api.js";
import { handlePatchAppsApi, isPatchAppsApiPath, type PatchAppsApiDeps } from "./patch-apps-api.js";

/** The one URL prefix segment every patches route starts with. Rename here only. */
export const PATCH_ROUTE_SEGMENT = "patches";
/** The directory name under the daemon data directory that holds the slugs. Rename here only. */
export const PATCH_DIRECTORY_NAME = "patches";
/** The product noun for this mount in prose. Rename here only; existing Boosts naming is separate. */
export const PATCH_NOUN = "Patches";

export const PATCH_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

/** Whether `slug` satisfies the one patch-slug rule above. */
export function isValidPatchSlug(slug: string): boolean {
  return PATCH_SLUG_PATTERN.test(slug);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

/** The Content-Type for a patch file, by extension; unknown types download as octet-stream. */
export function contentTypeForPatch(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
}

export interface PatchesServerOptions {
  /** The daemon data directory; patches live under its patches directory, one folder per slug. */
  dataDirectory: string;
  /** Fixed port (tests); 0 picks a free loopback port. */
  port?: number;
  /** Trusted server-side owner/profile scope for defaultPatchApiDeps watcher reads. */
  watcherOwner?: RoutineOwnerScope;
  /** The dynamic api deps (tests inject fakes); defaults to the daemon's own stores/bridge. */
  api?: PatchApiDeps;
  /** Optional persistent personal software runtime + owner resolver for /patches/api/apps/. */
  appsApi?: PatchAppsApiDeps;
}

export interface PatchesServer {
  /** The route-segment base link on this loopback origin: append `<slug>/` for one page. */
  url: string;
  origin: string;
  port: number;
  close(): Promise<void>;
}

export type PatchResolution =
  { status: 200; slug: string; file: string } | { status: 400 | 404; error: string };

function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

/** Decoded path segments, or an error status: bad escapes are 400, encoded separators 404. */
function decodeSegments(pathname: string): { segments: string[] } | { status: 400 | 404 } {
  const segments: string[] = [];
  for (const raw of pathname.split("/").filter(Boolean)) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return { status: 400 };
    }
    // `%2f`/`%5c` decode to a separator inside one segment: never let them re-split the path.
    if (segment.includes("/") || segment.includes("\\") || segment.includes("\0"))
      return { status: 404 };
    segments.push(segment);
  }
  return { segments };
}

type Parsed =
  | { slug: string; rest: string[]; slugDir: string; target: string }
  | { status: 400 | 404; error: string };

/** Route segment, slug rule, dot segments and lexical containment (the try-free half). */
function parsePatchPath(root: string, segments: string[]): Parsed {
  if (segments[0] !== PATCH_ROUTE_SEGMENT || segments.length < 2)
    return { status: 404, error: "not found" };
  const slug = segments[1] ?? "";
  if (!isValidPatchSlug(slug)) return { status: 400, error: `invalid patch slug: ${slug}` };
  const rest = segments.slice(2);
  if (rest.some((segment) => segment === "." || segment === ".." || segment.startsWith(".")))
    return { status: 404, error: "not found" };
  const slugDir = resolve(root, slug);
  if (!inside(root, slugDir)) return { status: 404, error: "not found" };
  const target = rest.length ? resolve(slugDir, ...rest) : slugDir;
  if (!inside(slugDir, target)) return { status: 404, error: "not found" };
  return { slug, rest, slugDir, target };
}

/** Realpaths of root and slug dir, with the slug dir required to stay inside the root. */
async function realDirs(
  root: string,
  slugDir: string,
  slug: string,
): Promise<{ slugReal: string } | { status: 404; error: string }> {
  let rootReal: string;
  let slugReal: string;
  try {
    rootReal = await realpath(root);
    slugReal = await realpath(slugDir);
  } catch {
    return { status: 404, error: `no patch named ${slug}` };
  }
  if (!inside(rootReal, slugReal)) return { status: 404, error: "not found" };
  return { slugReal };
}

/** The target itself, or its `index.html` when it is a directory; undefined when missing. */
async function indexOrSelf(target: string): Promise<string | undefined> {
  try {
    return (await stat(target)).isDirectory() ? join(target, "index.html") : target;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a request pathname to the file to serve under `patchesRoot`, applying the slug,
 * dotfile, lexical-containment and symlink-containment rules stated at the top of this file.
 * A slug root (or any directory) serves its `index.html`; there is never a listing.
 */
export async function resolvePatchFile(
  patchesRoot: string,
  pathname: string,
): Promise<PatchResolution> {
  const decoded = decodeSegments(pathname);
  if ("status" in decoded) return { status: decoded.status, error: "not found" };
  const parsed = parsePatchPath(resolve(patchesRoot), decoded.segments);
  if ("status" in parsed) return parsed;
  const dirs = await realDirs(resolve(patchesRoot), parsed.slugDir, parsed.slug);
  if ("status" in dirs) return dirs;
  const file = await indexOrSelf(parsed.target);
  if (!file || !inside(parsed.slugDir, file)) return { status: 404, error: "not found" };
  let fileReal: string;
  try {
    fileReal = await realpath(file);
  } catch {
    return {
      status: 404,
      error: parsed.rest.length ? "not found" : `patch ${parsed.slug} has no index.html`,
    };
  }
  if (!inside(dirs.slugReal, fileReal)) return { status: 404, error: "not found" };
  return { status: 200, slug: parsed.slug, file: fileReal };
}

function sendJson(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify({ error }));
}

export async function startPatchesServer(options: PatchesServerOptions): Promise<PatchesServer> {
  const patchesRoot = join(options.dataDirectory, PATCH_DIRECTORY_NAME);
  let hosts = new Set<string>();
  const server = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, "unexpected error");
      else res.end();
    });
  });
  const api =
    options.api ??
    defaultPatchApiDeps(
      options.dataDirectory,
      options.watcherOwner ? { watcherOwner: options.watcherOwner } : undefined,
    );
  const isApiPath = (pathname: string): boolean =>
    pathname === PATCH_SITE_CALL_PATH ||
    pathname === PATCH_WATCHERS_PATH ||
    isPatchAppsApiPath(pathname);

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isAppsApi = isPatchAppsApiPath(url.pathname);
    // Static pages may be opened by a programmatic top-level navigation (cross-site navigate);
    // the api routes keep the full guard with no navigation allowance.
    const refused = loopbackRefusal(req, hosts, {
      allowCrossSiteNavigation: !isApiPath(url.pathname),
    });
    if (refused) return sendJson(res, refused.status === 421 ? 403 : refused.status, refused.error);
    if (url.pathname === PATCH_SITE_CALL_PATH) return handlePatchSiteCall(api, req, res);
    if (url.pathname === PATCH_WATCHERS_PATH) return handlePatchWatchers(api, req, res, url);
    if (isAppsApi) {
      if (!options.appsApi) return sendJson(res, 404, "patch apps api not enabled");
      return handlePatchAppsApi(options.appsApi, req, res, url);
    }
    if (req.method !== "GET" && req.method !== "HEAD")
      return sendJson(res, 405, "patches are read-only: GET only");
    const resolved = await resolvePatchFile(patchesRoot, url.pathname);
    if (resolved.status !== 200) return sendJson(res, resolved.status, resolved.error);
    const body = await readFile(resolved.file);
    res.writeHead(200, {
      "content-type": contentTypeForPatch(resolved.file),
      "content-length": body.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }
  await new Promise<void>((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      hosts = loopbackHosts((server.address() as AddressInfo).port);
      resolveReady();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/${PATCH_ROUTE_SEGMENT}/`,
    origin,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
    },
  };
}
