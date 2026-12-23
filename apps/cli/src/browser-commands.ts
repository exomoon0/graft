import { browserAccess } from "./browser-access.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { flag, has, type Args } from "browserkit/dist/args.js";
import { out, printJson, printRows } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { waitForBrowser } from "./browser-wait.js";
import { dataDirectory } from "./client.js";
import type { DaemonHost } from "./host.js";
import { readJournal } from "./host.js";
import { repl } from "./repl.js";
import { handoffLine, statusHandoffLines, type HandoffTab } from "./handoff-lines.js";
import { executionEventLine, executionSummaryLine, projectTimeline } from "./execution-timeline.js";
import { formatSiteHealthRow, siteHealthFromReply } from "./site-health-lines.js";

// The browser itself, as Graft sees it: the daemon and the user's Chrome. These replace the
// bridge-only commands (status, tabs, repl, journal, serve) browserkit's own command line has.

const TABS = `(await browser.tabs()).map((tab) => ({ target: tab.target, title: tab.title, url: tab.url, graftUi: tab.graftUi === true, ...(tab.handoff ? { handoff: tab.handoff } : {}) }))`;

/** Status's hand-off lines are extra: a busy Chrome must not hold `graft status` open. */
const STATUS_EXTRA_MS = 400;
function quick<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), STATUS_EXTRA_MS);
    timer.unref();
    work.then(
      (value) => (clearTimeout(timer), resolve(value)),
      () => (clearTimeout(timer), resolve(undefined)),
    );
  });
}

/** The Patches base link from patches-connection.json, when the mount is running. */
async function patchesUrl(): Promise<string | undefined> {
  try {
    const state = JSON.parse(
      await readFile(join(dataDirectory(), "patches-connection.json"), "utf8"),
    ) as { url?: unknown };
    return typeof state.url === "string" && state.url ? state.url : undefined;
  } catch {
    return undefined;
  }
}

async function statusExecution(args: Args, executionId: string): Promise<number> {
  const timeline = await projectTimeline({ dataDir: dataDirectory(), executionId });
  if (!timeline.events.length) {
    process.stderr.write(`No execution ${executionId}.\n`);
    return 1;
  }
  if (has(args, "json")) printJson(timeline);
  else for (const event of timeline.events) out(executionEventLine(event));
  return 0;
}

function printStatusSiteHealth(rows: ReturnType<typeof siteHealthFromReply>): void {
  if (!rows?.length) return;
  out("Site health (raw observed counters):");
  for (const row of rows) out(`  ${formatSiteHealthRow(row)}`);
}

function statusJson(
  browsers: number,
  patches: string | undefined,
  siteHealth: ReturnType<typeof siteHealthFromReply>,
  executions: unknown[],
): Record<string, unknown> {
  return {
    running: true,
    browsers,
    ...(patches ? { patchesUrl: patches } : {}),
    ...(siteHealth !== undefined ? { siteHealth } : {}),
    timeline: executions,
  };
}

async function status(host: DaemonHost, args: Args): Promise<number> {
  const executionId = args.positional[0];
  if (executionId) return statusExecution(args, executionId);
  const client = await host.connect();
  const healthPromise = quick(client.health(350));
  const browsers = await waitForBrowser(() => client.settings(undefined));
  const health = await healthPromise;
  const access = browserAccess(health, browsers.length > 0);
  const siteHealth = siteHealthFromReply(health);
  const patches = host.hasRemoteTarget()
    ? await client
        .patches({ action: "url" })
        .then((reply) =>
          reply.ok === true && typeof reply.url === "string" ? reply.url : undefined,
        )
        .catch(() => undefined)
    : await patchesUrl();
  const timeline = await projectTimeline({ dataDir: dataDirectory(), limit: 5 }).catch(() => ({
    executions: [],
    events: [],
  }));
  if (has(args, "json")) {
    printJson({
      ...statusJson(browsers.length, patches, siteHealth, timeline.executions),
      browserAccess: access,
    });
    return 0;
  }
  out("Browser access: " + access);
  if (patches) out(`Patches: ${patches}`);
  out(
    browsers.length
      ? `Graft is running; ${browsers.length} browser(s) connected.`
      : "Graft is running; no browser connected yet. It reconnects on its own after a restart; if it stays this way, load Graft in Chrome.",
  );
  if (browsers.length) {
    const list = ((await quick(host.runInBrowser(TABS, { session: "cli", timeoutMs: 2_000 }))) ??
      []) as HandoffTab[];
    for (const line of statusHandoffLines(list)) out(line);
  }
  printStatusSiteHealth(siteHealth);
  if (timeline.executions.length) {
    out("Recent executions:");
    for (const summary of timeline.executions) out(executionSummaryLine(summary));
  }
  return 0;
}

async function tabs(host: DaemonHost, args: Args): Promise<number> {
  const list = ((await host.runInBrowser(TABS, { session: "cli" })) ?? []) as (HandoffTab & {
    url?: string;
    graftUi?: boolean;
  })[];
  if (has(args, "json")) {
    printJson(list);
    return 0;
  }
  for (const tab of list) {
    printRows([
      [tab.target?.tabId, tab.graftUi ? `${tab.title ?? ""} (Graft UI)` : tab.title, tab.url],
    ]);
    if (tab.handoff) out(handoffLine(tab.handoff));
  }
  return 0;
}

async function journal(args: Args): Promise<number> {
  const session = args.positional[0] ?? "cli";
  const limit = Number(flag(args, "limit") ?? 50);
  const entries = await readJournal(session, limit);
  if (has(args, "json")) printJson(entries);
  else if (!entries.length) out("No journal entries.");
  else
    for (const entry of entries)
      out(
        `${String(entry.ts ?? "")} ${entry.isError ? "ERR" : "ok "} ${String(entry.durationMs ?? 0)}ms ${String(entry.resultPreview ?? "").slice(0, 120)}`,
      );
  return 0;
}

async function serve(host: DaemonHost, args: Args): Promise<number> {
  let state: { endpoint?: string; pid?: number };
  try {
    state = JSON.parse(await readFile(join(dataDirectory(), "core-connection.json"), "utf8")) as {
      endpoint?: string;
      pid?: number;
    };
  } catch {
    throw new Error(
      "Graft is not running. Open Chrome with Graft loaded (the daemon starts with it), then retry.",
    );
  }
  if (has(args, "json")) printJson(state);
  else {
    out(`Graft's daemon answers at ${state.endpoint ?? "?"} (pid ${state.pid ?? "?"}).`);
    out("Connected. Press Ctrl+C to stop watching.");
  }
  await host.connect();
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  return 0;
}

export function browserCommands(host: DaemonHost): Command[] {
  return [
    {
      name: "status",
      group: "Control",
      summary: "show Graft, connected browsers and the execution timeline; or one execution by id",
      help: `Usage: graft status [<execution-id>] [--json]

With no id: whether Graft and a browser are connected, pending hand-offs, Patches link, raw
observed per-site request counters (recent success, 429/error counts and median latency from
browser.fetch and page.request), and the recent execution timeline (projected from CLI cell,
watcher/handoff and remote task events). With an execution id: every event of that one
execution. --json prints the projection.`,
      run: (args) => status(host, args),
    },
    {
      name: "tabs",
      group: "Control",
      summary: "list the browser's open tabs",
      help: `Usage: graft tabs [--json]

Prints tab id, title and URL, one tab per line; --json prints the browser's own entries.`,
      run: (args) => tabs(host, args),
    },
    {
      name: "repl",
      group: "Control",
      summary: "run a browser_code cell",
      help: `Usage: graft repl "<code>" | @file.js | - [--session name] [--browser name] [--host remote] [--timeout s] [--quiet] [--no-ad-block]

The last expression is returned. Variables and tabs persist per session. @file.js runs code from
a file and - reads it from stdin, so long cells need no quoting. --timeout is in seconds (30,
500ms and 2s also work; default 60); a timed-out cell closes the session's own tabs and jobs.
--browser keeps the session in one Chrome profile (a name from graft browsers). --host <remote>
routes to a named remote daemon; --browser <profile>@<remote> pins an authorized profile there.
--quiet hides
Graft's own tips and receipts while your console.log output still prints; errors stay on stderr
and the exit code is kept. --no-ad-block opts this run out of the default local ads/tracking
blocker (or set GRAFT_AD_BLOCK=0).`,
      run: (args) => repl(host, args),
    },
    {
      name: "journal",
      group: "Browser",
      summary: "show the last cells a session ran",
      help: `Usage: graft journal [session] [--limit n] [--json]`,
      run: journal,
    },
    {
      name: "serve",
      group: "Browser",
      summary: "watch the daemon's Core endpoint in the foreground",
      help: `Usage: graft serve

Usually the daemon starts with Chrome; this keeps a process attached to watch it.`,
      run: (args) => serve(host, args),
    },
  ];
}
