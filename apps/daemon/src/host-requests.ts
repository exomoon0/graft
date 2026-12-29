import {
  createHostHandler,
  type HostRequestContext,
  type HostSiteRules,
} from "@browserkit/tools/host";
import type { RoutineOwnerScope } from "@graft/domain";
import type { ModelLike } from "@browserkit/tools/site-to-api";
import { rateLimitRequest } from "./origin-rate-limit.js";

// Graft's side of the one host handler: credentials, site rules and mapped-site calls are
// browserkit's; Graft adds only its own storage (workspace, site skills, saved reads) through
// `extra`. `source` decides whether a typed-user `allow` may lift a block; routines, checks and
// outside sessions always get `allow: []`.

export type { HostRequestContext };

export type SiteRulesAnswer = HostSiteRules;

export type SiteRulesProvider = (scope: string) => SiteRulesAnswer | Promise<SiteRulesAnswer>;

export interface HostHandlerOptions {
  source: HostRequestContext["source"];
  watcherOwner?: RoutineOwnerScope;
  /** What this run must stay off. Only a chat's answer may carry `allow`. */
  siteRules?: SiteRulesProvider;
  /** Graft's mapped-site call path, so its browser calls stay attributed to this chat. */
  siteMapper?: (request: unknown, context: HostRequestContext) => Promise<unknown> | undefined;
  /** The fast model page.observe / page.act use. */
  model?: () => Promise<ModelLike | undefined>;
  /** Graft-only requests: workspace files, site skills, saved reads. */
  extra?: (request: unknown, context: HostRequestContext) => Promise<unknown> | undefined;
}

type LiveViews = (request: { liveView: string } & Record<string, unknown>) => Promise<unknown>;
let liveViews: LiveViews | undefined;

/** The daemon's live viewers: `{liveView: 'start'|'stop'|'list'}` from any browser code run. */
export function useLiveViews(handler: LiveViews | undefined): void {
  liveViews = handler;
}

function liveViewRequest(request: unknown): Promise<unknown> | undefined {
  const value = request as ({ liveView?: unknown } & Record<string, unknown>) | null;
  if (typeof value?.liveView !== "string") return undefined;
  if (!liveViews)
    return Promise.reject(new Error("UNSUPPORTED: live viewers run in the Graft daemon"));
  return liveViews(value as { liveView: string } & Record<string, unknown>);
}

type TabHandoffs = (request: { tabHandoff: string } & Record<string, unknown>) => Promise<unknown>;
let tabHandoffs: TabHandoffs | undefined;

/** The daemon's interactive tab hand-offs: `{tabHandoff: 'start'|'stop'|'list', ...}`. */
export function useTabHandoffs(handler: TabHandoffs | undefined): void {
  tabHandoffs = handler;
}

function tabHandoffRequest(request: unknown): Promise<unknown> | undefined {
  const value = request as ({ tabHandoff?: unknown } & Record<string, unknown>) | null;
  if (typeof value?.tabHandoff !== "string") return undefined;
  if (!tabHandoffs)
    return Promise.reject(new Error("UNSUPPORTED: tab hand-offs run in the Graft daemon"));
  return tabHandoffs(value as { tabHandoff: string } & Record<string, unknown>);
}

type Decisions = (
  context: { state: Record<string, unknown>; questions: Record<string, Record<string, unknown>> },
  owner: string,
) => Promise<unknown>;
let decisions: Decisions | undefined;

/** The daemon's decision model, for browser.decide() and sweep `judge` from any browser code. */
export function useDecisions(handler: Decisions | undefined): void {
  decisions = handler;
}

/** `{decide: questions, about}` from browser.decide(), answered for `owner`. Else undefined. */
export function decisionRequest(request: unknown, owner: string): Promise<unknown> | undefined {
  const value = request as { decide?: unknown; about?: unknown } | null;
  if (!value?.decide || typeof value.decide !== "object" || Array.isArray(value.decide))
    return undefined;
  if (!decisions)
    return Promise.reject(new Error("UNSUPPORTED: the decision model runs in the Graft daemon"));
  const about = value.about;
  const state =
    about && typeof about === "object" && !Array.isArray(about)
      ? (about as Record<string, unknown>)
      : {};
  return decisions(
    { state, questions: value.decide as Record<string, Record<string, unknown>> },
    owner,
  );
}

/** The daemon's watcher-history query handler, for watcher.history() from browser code. */
type WatcherHistoryHandler = (
  request: Record<string, unknown>,
  scope?: RoutineOwnerScope,
) => Promise<unknown> | unknown;
let watcherHistoryHandler: WatcherHistoryHandler | undefined;

export function useWatcherHistory(handler: WatcherHistoryHandler | undefined): void {
  watcherHistoryHandler = handler;
}

/** `{watcherHistory: 'history', name, limit?, since?, until?, ...}` from watcher.history(). */
export function watcherHistoryRequest(
  request: unknown,
  scope?: RoutineOwnerScope,
): Promise<unknown> | undefined {
  const value = request as { watcherHistory?: unknown } | null;
  if (value?.watcherHistory !== "history") return undefined;
  if (!watcherHistoryHandler)
    return Promise.reject(new Error("UNSUPPORTED: watcher history runs in the Graft daemon"));
  return Promise.resolve(watcherHistoryHandler(value as Record<string, unknown>, scope));
}

/** Where browser.changes() keeps its sets: the daemon's SQLite store. */
export interface ChangeSetsStore {
  get(owner: string, name: string): Array<[string, unknown]> | undefined;
  put(owner: string, name: string, entries: Array<[string, unknown]>): boolean;
  deleteOwner?(owner: string): void;
}
let changeSets: ChangeSetsStore | undefined;

/** The daemon's store for browser.changes() baselines. */
export function useChangeSets(store: ChangeSetsStore | undefined): void {
  changeSets = store;
}

/** Drops every browser.changes() baseline stored for `owner` (no-op when no store is wired). */
export function deleteChangeSetsOwner(owner: string): void {
  if (!owner) return;
  changeSets?.deleteOwner?.(owner);
}

/** Cursor kind for watcher/chat browser.changes() baselines (independent of patch-export-ack). */
export const WATCHER_BASELINE_CURSOR_KIND = "watcher-baseline" as const;

/** Read-only snapshot of a browser.changes() baseline cursor, scoped to one owner. */
export interface ChangeSetCursorSnapshot {
  cursorKind: typeof WATCHER_BASELINE_CURSOR_KIND;
  readOnly: true;
  owner: string;
  name: string;
  exists: boolean;
  count: number;
  keys: string[];
}

function readChangeSetCursor(
  owner: string,
  name: string,
  requestedOwner: unknown,
): Promise<ChangeSetCursorSnapshot | null> {
  if (requestedOwner !== undefined && requestedOwner !== owner)
    return Promise.reject(
      new Error("CURSOR_SCOPE_DENIED: cannot inspect a cursor for another owner"),
    );
  if (!changeSets || !name) return Promise.resolve(null);
  const entries = changeSets.get(owner, name);
  const keys = entries
    ? [...new Set(entries.map(([key]) => key))].sort((a, b) => a.localeCompare(b))
    : [];
  return Promise.resolve({
    cursorKind: WATCHER_BASELINE_CURSOR_KIND,
    readOnly: true,
    owner,
    name,
    exists: entries !== undefined,
    count: keys.length,
    keys,
  });
}

/**
 * `{changeSets: 'load'|'save'|'cursor', name, entries?}` from browser.changes(), kept for
 * `owner`: a watcher's routine (`routine:<id>`) or a chat (`chat:<id>`). `'cursor'` is a
 * strictly read-only metadata view scoped to `owner` and rejects cross-owner overrides.
 * Undefined for any other request (never handles patch export ack watermarks).
 */
export function changeSetsRequest(request: unknown, owner: string): Promise<unknown> | undefined {
  const value = request as {
    changeSets?: unknown;
    name?: unknown;
    entries?: unknown;
    owner?: unknown;
  } | null;
  if (!value) return undefined;
  const action = value.changeSets;
  if (action !== "load" && action !== "save" && action !== "cursor") return undefined;
  const name = String(value.name ?? "").slice(0, 200);
  if (action === "cursor") return readChangeSetCursor(owner, name, value.owner);
  if (!changeSets || !name) return Promise.resolve(null);
  if (action === "load") {
    const entries = changeSets.get(owner, name);
    return Promise.resolve(entries ? { entries } : null);
  }
  if (!Array.isArray(value.entries))
    return Promise.reject(new Error("INVALID_INPUT: changeSets save needs entries"));
  const entries = (value.entries as unknown[]).filter(
    (entry): entry is [string, unknown] => Array.isArray(entry) && typeof entry[0] === "string",
  );
  return Promise.resolve({ saved: changeSets.put(owner, name, entries) });
}

/** The shared handler with Graft's provider; the source goes in the context of every call. */
export function createGraftHostHandler(
  options: HostHandlerOptions,
): (request: unknown, context: HostRequestContext) => Promise<unknown> | undefined {
  const siteRules = options.siteRules;
  const extra = options.extra;
  return createHostHandler({
    ...(siteRules ? { siteRules: (context: HostRequestContext) => siteRules(context.scope) } : {}),
    ...(options.siteMapper ? { siteMapper: options.siteMapper } : {}),
    extra: (request, context) =>
      rateLimitRequest(request) ??
      liveViewRequest(request) ??
      tabHandoffRequest(request) ??
      watcherHistoryRequest(request, options.watcherOwner) ??
      changeSetsRequest(request, `chat:${context.scope}`) ??
      decisionRequest(request, context.scope) ??
      extra?.(request, context),
    ...(options.model ? { model: options.model } : {}),
  });
}
