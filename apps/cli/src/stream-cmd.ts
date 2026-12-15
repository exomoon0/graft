import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import {
  assertReadOperation as assertMappedReadOperation,
  callMappedOperation,
  resolveMappedBrowser,
  siteHost,
  type MappedCallOptions,
} from "./mapped-call.js";
import type { ConnectedBrowser, ResolvedBrowser } from "./browser-selection.js";
import { installEpipeGuard } from "./epipe-guard.js";

// `graft stream`: one clean JSON line per event (NDJSON) on stdout, everything else on stderr.
// --ws follows a tab's WebSocket frames (the engine's Network.webSocketFrameReceived tap behind
// page.streams) and --op polls a mapped read operation. Ctrl+C (SIGINT) flushes and exits 0.

export const STREAM_HELP = `Usage: graft stream <site> --op <operation> [--interval <seconds>] [--params '<json>']
       graft stream <site> --ws <url-pattern> [--interval <seconds>] [--since <iso>]

Streams events as NDJSON: one JSON object per line on stdout, nothing else. Status and errors
go to stderr, so the output pipes straight into jq, a file, or another program:
  graft stream substack.com --op listInbox --interval 10 | tee inbox.ndjson
  graft stream example.com --ws 'wss://example.com/socket' --since 2026-01-01T00:00:00Z

  --op <operation>     poll this mapped read operation (only reads; an unknown or write
                       operation is refused before anything is called)
  --ws <pattern>       follow received WebSocket frames whose URL contains the pattern,
                       on an already-open tab for the site
  --interval <seconds> --op: seconds between polls (5). --ws: longest wait per batch (20)
  --since <iso>        --ws: only frames at or after this ISO time (buffered frames included).
                       --op: drop items whose own timestamp precedes it
  --params '<json>'    inputs for the operation, as one JSON object (--param k=v also works)
  --dedupe             --op: emit only brand-new items, tracked by id across polls (an item
                       whose id was already emitted is dropped even if its other fields changed)
  --browser <name>     which connected Chrome profile to use (see graft browsers); polls run
                       scoped to that profile's identity, and its disconnect stops the stream

Each line is {"ts": <iso>, "site": ..., "kind": "ws"|"op", ...}. For --op an array answer
streams item by item and an item is emitted once, when its content first appears. Ctrl+C ends
the stream cleanly with exit code 0.`;

export interface StreamOptions {
  site: string;
  operation?: string;
  wsPattern?: string;
  intervalMs?: number;
  sinceMs?: number;
  params: Record<string, unknown>;
  browser?: string;
  /** --op --dedupe: track seen items by id across polls, not by whole-item content. */
  dedupe?: boolean;
  help: boolean;
}

export interface StreamFrame {
  seq?: number;
  at?: number;
  url?: string;
  kind?: string;
  direction?: string;
  data?: unknown;
  json?: unknown;
  stream?: string;
  format?: string;
}

export interface StreamDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  now?: () => number;
  callOperation?(
    site: string,
    operation: string,
    params: Record<string, unknown>,
    options?: MappedCallOptions,
  ): Promise<unknown>;
  /** `--browser` pin (or the resolved identity source): --op polls run scoped to one profile. */
  browser?: string | undefined;
  connectedBrowsers?: (() => Promise<readonly ConnectedBrowser[]>) | undefined;
  assertReadOperation?(site: string, operation: string): Promise<void>;
  runCell?(
    code: string,
    options: { session: string; timeoutMs: number; browser?: string },
  ): Promise<unknown>;
  signal?: AbortSignal;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** One NDJSON line: compact JSON, terminated by exactly one newline, never any other text. */
export function ndjsonLine(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`;
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** The stdout line for one received WebSocket frame. */
export function formatWsEvent(frame: StreamFrame, site: string, nowMs: number): string {
  return ndjsonLine({
    ts: isoOf(typeof frame.at === "number" ? frame.at : nowMs),
    site,
    kind: "ws",
    ...(typeof frame.seq === "number" ? { seq: frame.seq } : {}),
    ...(frame.stream ? { stream: frame.stream } : {}),
    url: frame.url ?? "",
    direction: frame.direction ?? "received",
    data: frame.json ?? frame.data ?? null,
  });
}

/** The stdout line for one item of a polled read operation. */
export function formatOpEvent(
  site: string,
  operation: string,
  item: unknown,
  nowMs: number,
): string {
  return ndjsonLine({ ts: isoOf(nowMs), site, kind: "op", op: operation, data: item ?? null });
}

/** A received WebSocket frame matching the pattern and the --since time, if either was given. */
export function isStreamedWsFrame(
  frame: StreamFrame,
  pattern: string | undefined,
  sinceMs: number | undefined,
): boolean {
  if (frame.kind !== "ws" || frame.direction !== "received") return false;
  if (sinceMs !== undefined && (typeof frame.at !== "number" || frame.at < sinceMs)) return false;
  return !pattern || (frame.url ?? "").includes(pattern);
}

/** The events inside a polled answer: its items, or the whole answer as the single event. */
export function opEvents(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object") {
    const arrays = Object.values(result as Record<string, unknown>).filter(
      (value): value is unknown[] => Array.isArray(value),
    );
    const largest = arrays.sort((a, b) => b.length - a.length)[0];
    if (largest?.length) return largest;
  }
  return [result];
}

const TIME_FIELDS = ["at", "ts", "timestamp", "time", "created_at", "createdAt", "published_at"];

/** An item's own epoch-ms timestamp from its usual fields, when it carries one. */
export function itemTimeMs(item: unknown): number | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  for (const field of TIME_FIELDS) {
    const value = record[field];
    if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function valuedFlag(args: Args, name: string): string | undefined {
  if (args.flags[name] === true) throw new Error(`--${name} needs a value`);
  return flag(args, name);
}

function intervalMsOf(args: Args): number | undefined {
  const raw = valuedFlag(args, "interval");
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Error("--interval must be a positive number of seconds");
  return Math.round(seconds * 1000);
}

function sinceMsOf(args: Args): number | undefined {
  const raw = valuedFlag(args, "since");
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new Error(`--since is not an ISO time: ${raw}`);
  return parsed;
}

function streamParams(args: Args): Record<string, unknown> {
  const raw = flag(args, "params");
  const params: Record<string, unknown> = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  if (!params || typeof params !== "object" || Array.isArray(params))
    throw new Error("--params must be a JSON object");
  for (const [key, value] of Object.entries(args.flags))
    if (key.startsWith("param.") && typeof value === "string") params[key.slice(6)] = value;
  return params;
}

function checkStreamFlags(
  operation: string | undefined,
  wsPattern: string | undefined,
  dedupe: boolean,
): void {
  if (operation && wsPattern) throw new Error("Give only one of --op or --ws");
  if (dedupe && wsPattern)
    throw new Error("--dedupe only applies to --op polling; --ws frames are already sequenced");
  if (!operation && !wsPattern)
    throw new Error("Give --op <operation> or --ws <pattern> (see graft stream --help)");
}

function checkStreamChoice(
  help: boolean,
  site: string,
  operation: string | undefined,
  wsPattern: string | undefined,
  dedupe = false,
): void {
  if (help) return;
  if (!site) throw new Error(STREAM_HELP);
  checkStreamFlags(operation, wsPattern, dedupe);
}

/** Parses the flags; usage problems throw the help text or a one-line reason (exit 2). */
export function parseStreamArgs(args: Args): StreamOptions {
  const help = has(args, "help");
  const site = args.positional[0] ?? "";
  const operation = valuedFlag(args, "op");
  const wsPattern = valuedFlag(args, "ws");
  checkStreamChoice(help, site, operation, wsPattern, has(args, "dedupe"));
  const options: StreamOptions = {
    site: siteHost(site),
    params: streamParams(args),
    help,
  };
  if (operation) options.operation = operation;
  if (wsPattern) options.wsPattern = wsPattern;
  const intervalMs = intervalMsOf(args);
  if (intervalMs) options.intervalMs = intervalMs;
  const sinceMs = sinceMsOf(args);
  if (sinceMs !== undefined) options.sinceMs = sinceMs;
  const browser = flag(args, "browser");
  if (browser) options.browser = browser;
  if (has(args, "dedupe")) options.dedupe = true;
  return options;
}

/** The cell that finds the open tab whose host is (or sits under) the site, or null. */
export function wsResolveCell(site: string): string {
  const target = JSON.stringify(siteHost(site));
  return `const target = ${target};
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
const tabs = await browser.tabs();
const found = tabs.find((t) => { const h = hostOf(t.url); return h === target || h.endsWith("." + target); });
return found ? found.id : null;`;
}

/** The cells behind page.streams for one tab: start the tap, page its frames, stop the tap. */
export function wsStartCell(tabId: number): string {
  return `const p = await browser.tab(${tabId}); await p.streams.start({}); return true;`;
}

export function wsListCell(tabId: number, sinceSeq: number, waitMs: number): string {
  const wait =
    waitMs > 0 ? `await p.streams.waitFor({since: ${sinceSeq}}, ${Math.round(waitMs)}); ` : "";
  return `const p = await browser.tab(${tabId}); ${wait}const r = await p.streams.list({since: ${sinceSeq}}); return Array.isArray(r) ? r : r.frames;`;
}

export function wsStopCell(tabId: number): string {
  return `const p = await browser.tab(${tabId}); await p.streams.stop(); return true;`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Awaits a cell or poll, but answers at once when the stream is stopped (Ctrl+C). */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function framesOf(value: unknown): StreamFrame[] {
  if (Array.isArray(value)) return value as StreamFrame[];
  if (value && typeof value === "object" && Array.isArray((value as { frames?: unknown }).frames))
    return (value as { frames: StreamFrame[] }).frames;
  return [];
}

type WsCell = (code: string, timeoutMs: number) => Promise<unknown>;

function makeWsCell(options: StreamOptions, deps: StreamDeps): WsCell {
  const runCell = deps.runCell;
  if (!runCell) throw new Error("no browser runner is wired for --ws streaming");
  return (code, timeoutMs) =>
    runCell(code, {
      session: "cli-stream",
      timeoutMs,
      ...(options.browser ? { browser: options.browser } : {}),
    });
}

/** Writes the matching frames of one batch and returns the advanced seq cursor. */
function emitWsFrames(
  frames: StreamFrame[],
  options: StreamOptions,
  deps: StreamDeps,
  cursor: number,
): number {
  const now = deps.now ?? Date.now;
  let next = cursor;
  for (const frame of frames) {
    if (typeof frame.seq === "number") next = Math.max(next, frame.seq);
    if (isStreamedWsFrame(frame, options.wsPattern, options.sinceMs))
      deps.stdout(formatWsEvent(frame, options.site, now()));
  }
  return next;
}

async function streamWs(
  options: StreamOptions,
  deps: StreamDeps,
  signal: AbortSignal,
): Promise<number> {
  const cell = makeWsCell(options, deps);
  const waitMs = Math.min(options.intervalMs ?? 20_000, 55_000);
  const tabValue = await untilStopped(cell(wsResolveCell(options.site), 15_000), signal);
  if (typeof tabValue !== "number") {
    if (!signal.aborted)
      deps.stderr(`graft stream: no open tab for ${options.site}; open the site, then stream\n`);
    return signal.aborted ? 0 : 1;
  }
  const tabId = tabValue;
  let cursor = 0;
  let failures = 0;
  try {
    await untilStopped(cell(wsStartCell(tabId), 15_000), signal);
    while (!signal.aborted) {
      let frames: StreamFrame[];
      try {
        const value = await untilStopped(
          cell(wsListCell(tabId, cursor, cursor ? waitMs : 0), waitMs + 10_000),
          signal,
        );
        if (value === undefined) break;
        frames = framesOf(value);
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        if (++failures > 3) throw error;
        deps.stderr(`graft stream: ${message(error)} (retrying)\n`);
        await (deps.sleep ?? sleep)(1_000, signal);
        continue;
      }
      cursor = emitWsFrames(frames, options, deps, cursor);
    }
    return 0;
  } finally {
    await untilStopped(
      cell(wsStopCell(tabId), 5_000).catch(() => undefined),
      signal,
    ).catch(() => undefined);
  }
}

const ID_FIELDS = ["id", "_id", "uuid", "guid"];

/**
 * The --dedupe identity of one polled item: its `id` (or `_id`/`uuid`/`guid`) when it
 * carries a scalar one, else its whole JSON content. Same id with changed fields is the
 * same item for dedupe purposes — only brand-new ids are emitted.
 */
export function streamItemKey(item: unknown): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const field of ID_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value) return `id:${value}`;
      if (typeof value === "number" && Number.isFinite(value)) return `id:${value}`;
    }
  }
  return JSON.stringify(item) ?? "null";
}

/** Writes a polled answer's not-yet-seen, in-window items as NDJSON lines. */
function emitOpItems(
  result: unknown,
  options: StreamOptions,
  operation: string,
  seen: Set<string>,
  deps: StreamDeps,
): void {
  const now = deps.now ?? Date.now;
  for (const item of opEvents(result)) {
    const at = itemTimeMs(item);
    if (options.sinceMs !== undefined && at !== undefined && at < options.sinceMs) continue;
    const key = options.dedupe ? streamItemKey(item) : (JSON.stringify(item) ?? "null");
    if (seen.has(key)) continue;
    seen.add(key);
    deps.stdout(formatOpEvent(options.site, operation, item, now()));
  }
}

/**
 * The browser identity one poll runs in. With `current`, the identity is re-established
 * against the connected Chromes (a disconnect mid-stream refuses); without it, the named
 * browser (options pin over deps pin) is resolved for the first poll.
 */
function streamBrowserOf(
  options: StreamOptions,
  deps: StreamDeps,
  current?: ResolvedBrowser | undefined,
): Promise<ResolvedBrowser | undefined> {
  if (current)
    return resolveMappedBrowser({
      resolvedBrowser: current,
      connectedBrowsers: deps.connectedBrowsers,
      context: "graft stream --op",
    });
  const requested = options.browser ?? deps.browser;
  return resolveMappedBrowser({
    ...(requested ? { browser: requested } : {}),
    connectedBrowsers: deps.connectedBrowsers,
    context: "graft stream --op",
  });
}

function pollOptionsOf(deps: StreamDeps, resolved: ResolvedBrowser | undefined): MappedCallOptions {
  return {
    ...(resolved ? { resolvedBrowser: resolved } : {}),
    connectedBrowsers: deps.connectedBrowsers,
  };
}

type PollCall = (
  site: string,
  operation: string,
  params: Record<string, unknown>,
  options?: MappedCallOptions,
) => Promise<unknown>;

/** One poll: emit new items, or count the failure; false when the stream should stop. */
async function pollOnce(
  call: PollCall,
  options: StreamOptions,
  deps: StreamDeps,
  seen: Set<string>,
  signal: AbortSignal,
  resolved: ResolvedBrowser | undefined,
  failures: { count: number },
): Promise<boolean> {
  const operation = options.operation as string;
  try {
    const result = await untilStopped(
      call(options.site, operation, options.params, pollOptionsOf(deps, resolved)),
      signal,
    );
    if (result === undefined && signal.aborted) return false;
    failures.count = 0;
    emitOpItems(result, options, operation, seen, deps);
    return true;
  } catch (error) {
    if (signal.aborted) return false;
    if (++failures.count > 3) throw error;
    deps.stderr(`graft stream: ${message(error)} (retrying)\n`);
    return true;
  }
}

async function streamOp(
  options: StreamOptions,
  deps: StreamDeps,
  signal: AbortSignal,
): Promise<number> {
  const operation = options.operation as string;
  await (deps.assertReadOperation ?? assertMappedReadOperation)(options.site, operation);
  const call = deps.callOperation ?? callMappedOperation;
  const intervalMs = options.intervalMs ?? 5_000;
  const seen = new Set<string>();
  const failures = { count: 0 };
  // The explicit browser's identity scopes every poll and is re-established per poll: a
  // profile that disconnects mid-stream stops the stream instead of polling another Chrome.
  let resolved: ResolvedBrowser | undefined = await streamBrowserOf(options, deps);
  while (!signal.aborted) {
    if (resolved && deps.connectedBrowsers)
      resolved = await streamBrowserOf(options, deps, resolved);
    if (!(await pollOnce(call, options, deps, seen, signal, resolved, failures))) break;
    await (deps.sleep ?? sleep)(intervalMs, signal);
  }
  return 0;
}

function localSignal(deps: StreamDeps): { signal: AbortSignal; dispose(): void } {
  if (deps.signal) return { signal: deps.signal, dispose: () => undefined };
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return {
    signal: controller.signal,
    dispose: () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    },
  };
}

/** Runs the command; 2 for usage, 1 for a failed stream, 0 on completion or Ctrl+C. */
export async function runStream(args: Args, deps: StreamDeps): Promise<number> {
  let options: StreamOptions;
  try {
    options = parseStreamArgs(args);
  } catch (error) {
    deps.stderr(`${message(error)}\n`);
    return 2;
  }
  if (options.help) {
    deps.stdout(`${STREAM_HELP}\n`);
    return 0;
  }
  const { signal, dispose } = localSignal(deps);
  try {
    return options.operation
      ? await streamOp(options, deps, signal)
      : await streamWs(options, deps, signal);
  } catch (error) {
    deps.stderr(`graft stream: ${message(error)}\n`);
    return 1;
  } finally {
    dispose();
  }
}

export function streamCommand(host: DaemonHost): Command {
  return {
    name: "stream",
    group: "Use a site",
    summary: "stream a site's WebSocket frames or a read operation as NDJSON lines",
    help: STREAM_HELP,
    run: async (args) => {
      // `graft stream ... | head -n 3` ends the pipe early: exit 0, never a stack trace.
      const dispose = installEpipeGuard();
      try {
        return await runStream(args, {
          runCell: (code, options) => host.runInBrowser(code, options),
          ...(host.browser ? { browser: host.browser } : {}),
          connectedBrowsers: async () => {
            const reply = await host.browsers();
            if (reply.error) throw new Error(String(reply.error));
            return (reply.browsers as ConnectedBrowser[] | undefined) ?? [];
          },
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
        });
      } finally {
        dispose();
      }
    },
  };
}
