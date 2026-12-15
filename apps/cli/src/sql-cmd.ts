import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  assertReadOperation,
  callMappedOperation,
  listReadOperations,
  resolveMappedBrowser,
  siteHost,
  type MappedCallOptions,
} from "./mapped-call.js";
import type { ConnectedBrowser, ResolvedBrowser } from "./browser-selection.js";
import type { DaemonHost } from "./host.js";
import type { Projection, SyncMeta } from "./sql-store.js";
import { installEpipeGuard } from "./epipe-guard.js";

// sql-store (and with it node:sqlite, which warns as experimental on some Node versions) loads
// lazily, only when `graft sql` actually runs: importing this command must stay silent, or
// every other full command line invocation would carry the warning on stderr.
let storeModule: Promise<typeof import("./sql-store.js")> | undefined;

function loadStore(): Promise<typeof import("./sql-store.js")> {
  storeModule ??= import("./sql-store.js");
  return storeModule;
}

// `graft sql`: a local SQLite shelf over mapped sites. `sql sync <site> [--op <op>]` calls the
// site's read operations and projects each answer into `<site_slug>_<op_slug>`; `sql "<query>"`
// runs one read-only query over that shelf. Results go to stdout (JSON by default, so jq,
// sqlite3, duckdb and pandas interoperate); receipts and errors go to stderr only.

export const SQL_HELP = `Usage: graft sql "<query>" [--db <path>] [--json | --table] [--fresh <duration>] [--browser <name>]
       graft sql sync <site> [--op <operation>] [--db <path>] [--params '<json>'] [--browser <name>]

Sync a mapped site's read operations into clean SQLite tables, then ask the shelf questions
with ordinary SQL that any tool can read:

  graft sql sync substack.com --op listInbox
  graft sql "SELECT title, published_at FROM substack_com_list_inbox ORDER BY published_at DESC LIMIT 10"
  graft sql "SELECT * FROM substack_com_list_inbox" --table | head
  duckdb -c "SELECT count(*) FROM 'substack_com_list_inbox'" ~/.local/share/graft/web.sqlite

  --browser <name>   sync in this connected Chrome profile only (see graft browsers); the
                     resolved profile scopes the site session, and a disconnected or unknown
                     profile refuses the sync instead of falling back to another Chrome
  --db <path>        the SQLite file (default ~/.local/share/graft/web.sqlite)
  --op <operation>   sync only this read operation (default: every read operation of the site)
  --params '<json>'  inputs for the operation being called, as one JSON object
  --json             print the query answer as a JSON array (the default)
  --table            print the query answer as an aligned text table
  --fresh <duration> before querying, re-sync every queried table whose last sync is older than
                     the duration (30s, 5m, 1h, 2d, or seconds); synced tables are named on
                     stderr, stdout stays pure query output. Tables with no sync record are
                     left as they are — sync them first with graft sql sync

Queries are read-only: SELECT, WITH ... SELECT and EXPLAIN only, one statement at a time.
Syncing never writes to the site; it only calls read operations and writes the local file.`;

export interface SqlDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  listReadOperations?(site: string): Promise<string[]>;
  assertReadOperation?(site: string, operation: string): Promise<void>;
  callOperation?(
    site: string,
    operation: string,
    params: Record<string, unknown>,
    options?: MappedCallOptions,
  ): Promise<unknown>;
  /** `--browser <name>` (or the host-pinned browser): syncs run scoped to that profile only. */
  browser?: string | undefined;
  connectedBrowsers?: MappedCallOptions["connectedBrowsers"];
  query?(dbPath: string, query: string): unknown[];
  syncOne?(dbPath: string, site: string, operation: string, result: unknown): Projection;
  defaultDbPath?(): string;
  /** `--fresh`: the shelf's sync records (defaults to the real meta table) and the clock. */
  syncStates?(dbPath: string): SyncMeta[] | Promise<SyncMeta[]>;
  now?(): number;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function paramsOf(args: Args): Record<string, unknown> {
  const raw = flag(args, "param") ?? flag(args, "params");
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("--params must be a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * The browser identity one sync runs in: the --browser flag (or the deps/host pin), resolved
 * against the connected Chromes. Undefined when no browser was named; refuses when a named
 * browser cannot be established, so a sync never lands in another profile by accident.
 */
async function syncBrowserOf(
  args: Args,
  deps: SqlDeps,
  context: string,
): Promise<ResolvedBrowser | undefined> {
  const requested = flag(args, "browser") ?? deps.browser;
  if (!requested && !deps.connectedBrowsers) return undefined;
  return resolveMappedBrowser({
    ...(requested ? { browser: requested } : {}),
    connectedBrowsers: deps.connectedBrowsers,
    context,
  });
}

function callOptionsOf(
  deps: SqlDeps,
  resolved: ResolvedBrowser | undefined,
): MappedCallOptions | undefined {
  if (!resolved && !deps.connectedBrowsers) return undefined;
  return {
    ...(resolved ? { resolvedBrowser: resolved } : {}),
    connectedBrowsers: deps.connectedBrowsers,
  };
}

async function dbPathOf(args: Args, deps: SqlDeps): Promise<string> {
  const flagged = flag(args, "db") ?? deps.defaultDbPath?.();
  return flagged ?? (await loadStore()).defaultDbPath();
}

async function syncSite(args: Args, deps: SqlDeps): Promise<number> {
  const site = args.positional[1] ?? "";
  if (!site) throw new Error("Usage: graft sql sync <site> [--op <operation>] [--db <path>]");
  const host = siteHost(site);
  const dbPath = await dbPathOf(args, deps);
  const only = flag(args, "op");
  const listReads = deps.listReadOperations ?? listReadOperations;
  const assertRead = deps.assertReadOperation ?? assertReadOperation;
  const call = deps.callOperation ?? callMappedOperation;
  const syncOne = deps.syncOne ?? (await loadStore()).syncResult;
  const operations = only ? [only] : await listReads(host);
  if (only) await assertRead(host, only);
  if (!operations.length)
    throw new Error(
      `${host} has no read operations to sync (see graft sites; operations come from siteMapper.operations())`,
    );
  const params = paramsOf(args);
  const resolved = await syncBrowserOf(args, deps, "graft sql sync");
  const callOptions = callOptionsOf(deps, resolved);
  const synced: Projection[] = [];
  for (const operation of operations) {
    const result = await call(host, operation, params, callOptions);
    const projection = syncOne(dbPath, host, operation, result);
    synced.push(projection);
    deps.stderr(`synced ${projection.table} (${projection.rows} rows) -> ${dbPath}\n`);
  }
  deps.stdout(
    `${JSON.stringify(
      {
        db: dbPath,
        site: host,
        tables: synced.map((entry) => ({
          table: entry.table,
          rows: entry.rows,
          columns: entry.columns,
        })),
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

type SqlStore = typeof import("./sql-store.js");

/**
 * `--fresh <duration>`: re-sync the queried tables whose recorded sync is older than the
 * duration, before the query runs. Status goes to stderr only, so stdout stays parseable.
 * A table with no sync record cannot be refreshed (its site/operation are unknown) and is
 * skipped silently — the query then answers from whatever is on the shelf.
 */
async function refreshFresh(
  args: Args,
  deps: SqlDeps,
  store: SqlStore,
  dbPath: string,
  query: string,
): Promise<void> {
  if (args.flags.fresh === true)
    throw new Error("Usage: graft sql --fresh <duration> (30s, 5m, 1h, 2d)");
  const raw = flag(args, "fresh");
  if (raw === undefined) return;
  const freshMs = store.parseFreshDuration(raw);
  const now = deps.now ?? Date.now;
  const states = deps.syncStates ? await deps.syncStates(dbPath) : store.readSyncMeta(dbPath);
  const stale = store.staleSyncEntries(states, store.tablesInQuery(query), now(), freshMs);
  if (!stale.length) {
    deps.stderr(`graft sql: --fresh ${raw}: every queried table is fresh enough\n`);
    return;
  }
  const assertRead = deps.assertReadOperation ?? assertReadOperation;
  const call = deps.callOperation ?? callMappedOperation;
  const syncOne = deps.syncOne ?? store.syncResult;
  const params = paramsOf(args);
  const resolved = await syncBrowserOf(args, deps, "graft sql --fresh");
  const callOptions = callOptionsOf(deps, resolved);
  for (const entry of stale) {
    await assertRead(entry.site, entry.operation);
    const result = await call(entry.site, entry.operation, params, callOptions);
    const projection = syncOne(dbPath, entry.site, entry.operation, result);
    const ageMs = Math.max(0, now() - entry.syncedAt);
    deps.stderr(
      `graft sql: --fresh ${raw}: synced ${projection.table} (${projection.rows} rows, ` +
        `was ${Math.round(ageMs / 1000)}s old) -> ${dbPath}\n`,
    );
  }
}

async function runQuery(args: Args, deps: SqlDeps): Promise<number> {
  const query = args.positional.join(" ").trim();
  if (!query) throw new Error(`graft sql needs a query, e.g. graft sql "SELECT * FROM ..."`);
  const store = await loadStore();
  const dbPath = await dbPathOf(args, deps);
  await refreshFresh(args, deps, store, dbPath, query);
  const run = deps.query ?? store.queryRows;
  const rows = run(dbPath, query) as Record<string, unknown>[];
  const format = has(args, "table") ? "table" : "json";
  deps.stdout(store.formatRows(rows, format));
  return 0;
}

/** The friendly line for a query before anything was ever synced into the shelf. */
export const NO_TABLES_MESSAGE = "No synced tables yet. Run: graft sql sync <site> --op <op>";

/** The command; exit 2 for usage, 1 for a failed query or sync, 0 when the answer printed. */
export async function runSql(args: Args, deps: SqlDeps): Promise<number> {
  try {
    if (args.positional[0] === "sync") return await syncSite(args, deps);
    return await runQuery(args, deps);
  } catch (error) {
    const text = message(error);
    // sqlite's raw "unable to open database file" (the shelf does not exist yet) means
    // one thing to the user: nothing has been synced. Say that, with the next command.
    if (/unable to open database file/i.test(text)) {
      deps.stderr(`graft sql: ${NO_TABLES_MESSAGE}\n`);
      return 1;
    }
    deps.stderr(`graft sql: ${text}\n`);
    return /^(Usage:|--params|graft sql (needs|is read-only)|.*\bnot a read operation\b)/.test(text)
      ? 2
      : 1;
  }
}

export function sqlCommand(host?: DaemonHost): Command {
  return {
    name: "sql",
    group: "Use a site",
    summary: "sync mapped sites into local SQLite and query them with SQL",
    help: SQL_HELP,
    run: async (args) => {
      // `graft sql "..." --table | head` closes the pipe early: exit 0, never a stack trace.
      const dispose = installEpipeGuard();
      try {
        return await runSql(args, {
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
          ...(host?.browser ? { browser: host.browser } : {}),
          ...(host
            ? {
                connectedBrowsers: async () => {
                  const reply = await host.browsers();
                  if (reply.error) throw new Error(String(reply.error));
                  return (reply.browsers as ConnectedBrowser[] | undefined) ?? [];
                },
              }
            : {}),
        });
      } finally {
        dispose();
      }
    },
  };
}
