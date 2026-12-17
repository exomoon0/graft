import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { JobRecord, JobStatus } from "@graft/utilities";

// `graft queue`: a crash-safe SQLite job queue with leases, heartbeats, reclaim, retry with
// exponential backoff, dedupe keys and dead-lettering. Purely local; no daemon or Chrome needed.

export const QUEUE_HELP = `Usage: graft queue enqueue <type> [--payload '<json>'] [--dedupe-key <key>]
                         [--priority <n>] [--delay-ms <n>] [--max-attempts <n>] [--path <db>] [--json]
       graft queue claim --worker <id> [--lease-ms <ms>] [--types a,b] [--path <db>] [--json]
       graft queue heartbeat <jobId> --worker <id> [--extend-ms <ms>] [--path <db>] [--json]
       graft queue complete <jobId> --worker <id> [--result '<json>'] [--path <db>] [--json]
       graft queue fail <jobId> --worker <id> [--error <message>] [--retry-delay-ms <ms>]
                          [--path <db>] [--json]
       graft queue reclaim [--path <db>] [--json]
       graft queue requeue <jobId> [--path <db>] [--json]
       graft queue list [--state queued|running|completed|dead_letter] [--type <type>]
                        [--limit <n>] [--path <db>] [--json]
       graft queue stats [--path <db>] [--json]
       graft queue purge --older-than-ms <ms> [--path <db>] [--json]

A durable SQLite job queue with expiring leases. A worker that dies leaves its lease behind;
the next claim reclaims it, retries with exponential backoff, or dead-letters once attempts are
exhausted. A dedupe key is idempotent while a matching job is queued or running.

  --path <db>        the SQLite queue file (default: <data dir>/utilities/lease-queue.sqlite;
                     GRAFT_LEASE_QUEUE_DB overrides the default)
  --worker <id>      worker identity for claim, heartbeat, complete and fail
  --state <status>   filter list by job status
  --json             print machine-readable JSON`;

export interface QueueDeps {
  stdout(text: string): void;
  stderr(text: string): void;
}

const STATUSES = new Set<JobStatus>(["queued", "running", "completed", "dead_letter"]);

function numberFlag(args: Args, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
}

function jsonFlag(args: Args, name: string): unknown {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`--${name} must be valid JSON`);
  }
}

function workerOf(args: Args): string {
  const worker = flag(args, "worker");
  if (!worker) throw new Error(QUEUE_HELP);
  return worker;
}

function printJson(deps: QueueDeps, value: unknown): void {
  deps.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function printJob(deps: QueueDeps, job: JobRecord | null, json: boolean): void {
  if (json) {
    printJson(deps, job);
    return;
  }
  if (!job) {
    deps.stdout("No job.\n");
    return;
  }
  deps.stdout(
    `${job.id}\t${job.type}\t${job.status}\tattempts=${job.attempts}/${job.maxAttempts}\t` +
      `availableAt=${job.availableAt}\tleaseUntil=${job.leaseUntil ?? ""}\tworker=${job.workerId ?? ""}\n`,
  );
}

async function enqueueAction(
  args: Args,
  deps: QueueDeps,
  queue: import("@graft/utilities").LeaseQueue,
): Promise<number> {
  const type = args.positional[1];
  if (!type) throw new Error(QUEUE_HELP);
  const payload = jsonFlag(args, "payload");
  const dedupeKey = flag(args, "dedupe-key");
  const priority = numberFlag(args, "priority");
  const delayMs = numberFlag(args, "delay-ms");
  const maxAttempts = numberFlag(args, "max-attempts");
  const result = queue.enqueue({
    type,
    ...(payload === undefined ? {} : { payload }),
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
    ...(priority === undefined ? {} : { priority }),
    ...(delayMs === undefined ? {} : { delayMs }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  });
  if (has(args, "json")) printJson(deps, result);
  else {
    printJob(deps, result.job, false);
    if (result.deduped) deps.stderr("deduped: an active job with this dedupe key already exists\n");
  }
  return 0;
}

async function claimAction(
  args: Args,
  deps: QueueDeps,
  queue: import("@graft/utilities").LeaseQueue,
): Promise<number> {
  const worker = workerOf(args);
  const leaseMs = numberFlag(args, "lease-ms");
  const rawTypes = flag(args, "types");
  const types = rawTypes
    ? rawTypes
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const job = queue.claim(worker, {
    ...(leaseMs === undefined ? {} : { leaseMs }),
    ...(types.length > 0 ? { types } : {}),
  });
  printJob(deps, job, has(args, "json"));
  return 0;
}

async function jobAction(
  action: string,
  args: Args,
  deps: QueueDeps,
  queue: import("@graft/utilities").LeaseQueue,
): Promise<number> {
  const jobId = args.positional[1];
  if (!jobId) throw new Error(QUEUE_HELP);
  if (action === "heartbeat") {
    const heartbeat = queue.heartbeat(
      jobId,
      workerOf(args),
      numberFlag(args, "extend-ms") ?? 60_000,
    );
    if (has(args, "json")) printJson(deps, heartbeat);
    else deps.stdout(`extended=${heartbeat.extended} leaseUntil=${heartbeat.leaseUntil ?? ""}\n`);
    return 0;
  }
  if (action === "requeue") {
    printJob(deps, queue.requeueDeadLetter(jobId), has(args, "json"));
    return 0;
  }
  const worker = workerOf(args);
  if (action === "complete") {
    printJob(deps, queue.complete(jobId, worker, jsonFlag(args, "result")), has(args, "json"));
    return 0;
  }
  const retryDelayMs = numberFlag(args, "retry-delay-ms");
  const job = queue.fail(jobId, worker, flag(args, "error") ?? "job failed", {
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
  });
  printJob(deps, job, has(args, "json"));
  return 0;
}

async function listAction(
  args: Args,
  deps: QueueDeps,
  queue: import("@graft/utilities").LeaseQueue,
): Promise<number> {
  const state = flag(args, "state");
  if (state !== undefined && !STATUSES.has(state as JobStatus)) {
    throw new Error("--state must be queued, running, completed, or dead_letter");
  }
  const type = flag(args, "type");
  const limit = numberFlag(args, "limit");
  const jobs = queue.list({
    ...(state === undefined ? {} : { status: state as JobStatus }),
    ...(type === undefined ? {} : { type }),
    ...(limit === undefined ? {} : { limit }),
  });
  if (has(args, "json")) printJson(deps, jobs);
  else for (const job of jobs) printJob(deps, job, false);
  return 0;
}

type Queue = import("@graft/utilities").LeaseQueue;
type QueueHandler = (args: Args, deps: QueueDeps, queue: Queue) => Promise<number>;

async function reclaimAction(deps: QueueDeps, queue: Queue, json: boolean): Promise<number> {
  const result = queue.reclaimExpired();
  if (json) printJson(deps, result);
  else deps.stdout(`requeued=${result.requeued} deadLettered=${result.deadLettered}\n`);
  return 0;
}

async function statsAction(deps: QueueDeps, queue: Queue, json: boolean): Promise<number> {
  const stats = queue.stats();
  if (json) printJson(deps, stats);
  else {
    deps.stdout(
      `total=${stats.total} queued=${stats.queued} running=${stats.running} ` +
        `completed=${stats.completed} deadLetter=${stats.deadLetter} ` +
        `availableNow=${stats.availableNow} expiredLeases=${stats.expiredLeases}\n`,
    );
  }
  return 0;
}

async function purgeAction(
  args: Args,
  deps: QueueDeps,
  queue: Queue,
  json: boolean,
): Promise<number> {
  const olderThanMs = numberFlag(args, "older-than-ms");
  if (olderThanMs === undefined) throw new Error(QUEUE_HELP);
  const removed = queue.purgeCompleted(olderThanMs);
  if (json) printJson(deps, { removed });
  else deps.stdout(`removed=${removed}\n`);
  return 0;
}

const QUEUE_HANDLERS: Record<string, QueueHandler> = {
  enqueue: enqueueAction,
  claim: claimAction,
  heartbeat: (args, deps, queue) => jobAction("heartbeat", args, deps, queue),
  complete: (args, deps, queue) => jobAction("complete", args, deps, queue),
  fail: (args, deps, queue) => jobAction("fail", args, deps, queue),
  requeue: (args, deps, queue) => jobAction("requeue", args, deps, queue),
  list: listAction,
  reclaim: (args, deps, queue) => reclaimAction(deps, queue, has(args, "json")),
  stats: (args, deps, queue) => statsAction(deps, queue, has(args, "json")),
  purge: (args, deps, queue) => purgeAction(args, deps, queue, has(args, "json")),
};

/** Runs one `graft queue` action. */
export async function runQueue(
  args: Args,
  deps: QueueDeps = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const action = args.positional[0] ?? "";
  const handler = QUEUE_HANDLERS[action];
  if (!handler) throw new Error(QUEUE_HELP);
  const mod = await import("@graft/utilities");
  const queue = new mod.LeaseQueue({ path: flag(args, "path") ?? mod.defaultLeaseQueuePath() });
  try {
    return await handler(args, deps, queue);
  } finally {
    queue.close();
  }
}

export function queueCommand(): Command {
  return {
    name: "queue",
    group: "Utilities",
    summary: "crash-safe SQLite job queue: enqueue, claim, heartbeat, complete, fail, stats",
    help: QUEUE_HELP,
    run: (args) => runQueue(args),
  };
}
