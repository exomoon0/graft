import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { FastPollerOptions, PollResult } from "@graft/utilities";

// `graft poll`: a one-shot or repeated HTTP/2 diff poll against an explicit URL, with
// conditional requests (ETag/Last-Modified), bounded backoff, cookies/headers, and an optional
// loopback webhook. Purely local; no daemon or Chrome required.

export const POLL_HELP = `Usage: graft poll <url> [--count <n>] [--interval-ms <ms>]
                        [--header 'Name: Value'] [--cookie 'name=value']
                        [--webhook <url>] [--jitter-ms <ms>] [--json]

Polls one explicitly configured endpoint over HTTP/2, normalises JSON/HTML/text rows, and
reports additions, changes and removals between polls. Sends If-None-Match / If-Modified-Since
after the first response, honours Retry-After, and backs off exponentially on network/5xx errors.

  --count <n>        number of polls to run (default 1, maximum 1000)
  --interval-ms <ms> poll interval, 500-5000 (default 1000)
  --header 'N: V'    add one request header
  --cookie 'n=v'     add one cookie
  --webhook <url>    POST new-item events to a loopback URL
  --jitter-ms <ms>   add 0..ms random jitter to the next poll time
  --json             print machine-readable JSON results`;

export interface PollDeps {
  stdout(text: string): void;
  stderr(text: string): void;
}

function numberFlag(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

function headerOf(args: Args): Record<string, string> | undefined {
  const raw = flag(args, "header");
  if (raw === undefined) return undefined;
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`--header must be "Name: Value", got "${raw}"`);
  return { [raw.slice(0, colon).trim()]: raw.slice(colon + 1).trim() };
}

function cookieOf(args: Args): { name: string; value: string } | undefined {
  const raw = flag(args, "cookie");
  if (raw === undefined) return undefined;
  const equals = raw.indexOf("=");
  if (equals <= 0) throw new Error(`--cookie must be "name=value", got "${raw}"`);
  return { name: raw.slice(0, equals).trim(), value: raw.slice(equals + 1).trim() };
}

function setIfDefined<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

function countOf(args: Args): number {
  const count = Math.floor(numberFlag(args, "count") ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new Error("--count must be an integer from 1 to 1000");
  }
  return count;
}

function optionsOf(args: Args, url: string): FastPollerOptions {
  const options: FastPollerOptions = { url };
  setIfDefined(options, "intervalMs", numberFlag(args, "interval-ms"));
  setIfDefined(options, "jitterMs", numberFlag(args, "jitter-ms"));
  setIfDefined(options, "headers", headerOf(args));
  const cookie = cookieOf(args);
  if (cookie) options.cookies = [cookie];
  const webhook = flag(args, "webhook");
  if (webhook) options.webhook = { url: webhook };
  return options;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lineOf(result: PollResult): string {
  return (
    `status=${result.status ?? ""} added=${result.added} changed=${result.changed} ` +
    `removed=${result.removed} skipped=${result.skipped ?? ""} error=${result.error ?? ""} ` +
    `nextPollAt=${result.nextPollAt ?? ""}\n`
  );
}

async function waitForNext(
  poller: import("@graft/utilities").FastPoller,
  result: PollResult,
): Promise<void> {
  const next = result.nextPollAt ? Date.parse(result.nextPollAt) : Number.NaN;
  const wait = Number.isFinite(next) ? Math.max(0, next - Date.now()) : poller.intervalMs;
  if (wait > 0) await sleep(wait);
}

/** Runs `graft poll` against one URL. */
export async function runPoll(
  args: Args,
  deps: PollDeps = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const url = args.positional[0];
  if (!url) throw new Error(POLL_HELP);
  const count = countOf(args);
  const mod = await import("@graft/utilities");
  const poller = new mod.FastPoller(optionsOf(args, url));
  const results: PollResult[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const result = await poller.pollOnce();
      results.push(result);
      if (index + 1 < count) await waitForNext(poller, result);
    }
    if (has(args, "json")) {
      deps.stdout(`${JSON.stringify(count === 1 ? results[0] : results, null, 2)}\n`);
    } else {
      for (const result of results) deps.stdout(lineOf(result));
    }
    return 0;
  } finally {
    await poller.stop();
  }
}

export function pollCommand(): Command {
  return {
    name: "poll",
    group: "Utilities",
    summary: "HTTP/2 diff poller with conditional requests, backoff, and webhook hooks",
    help: POLL_HELP,
    run: (args) => runPoll(args),
  };
}
