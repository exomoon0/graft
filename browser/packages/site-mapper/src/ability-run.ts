// Runs an ability's ways. Reads are ordered by per-way stats (last success first, then stored
// order) and a way with three failures in a row waits out its retry. Writes stay in stored order
// and stop after a way may have committed. The caller records stats. A way that loses its tab
// retries once on a fresh tab (a write only before its commit step), and a tab-lost failure
// does not count toward the retry backoff.

import { attemptWay, fill, type AbilityWriteProgress } from "./ability-attempt.js";
import { compareWays, oracleFor, shouldDiffer, type DifferResult } from "./ability-differ.js";
import { queueHeal } from "./ability-heal.js";
import { unknownInputMessage } from "./ability-contract.js";
import { contractGap, isPartial, readBackOf } from "./ability-guard.js";
import { needsError } from "./ability-needs.js";
import {
  assertInputsApplied,
  pageRows,
  readRecords,
  rowsOf,
  usesRecordRuntime,
  type AbilityPage,
} from "./ability-records.js";
import { resultMismatch } from "./ability-assert.js";
import { expectedShape, shapeDrift, shapeOf, unusableAnswer } from "./ability-shape.js";
import { inBackoff, isTabLostError, orderWays, wayId, type WayNote } from "./ability-stats.js";
import {
  AbilityWriteError,
  claimWriteKey,
  checkpointAbilityStep,
  classifyFailure,
  commitReceipt,
  READ_BACK_NOTE,
  implicitWriteKey,
  readBack,
  recordWriteKey,
  releaseWriteKey,
  writeKey,
  type WriteOutcome,
} from "./ability-writes.js";
import type {
  Ability,
  AbilityHost,
  AbilityRunOptions,
  AbilityRunResult,
  AbilityVia,
  AbilityWay,
} from "./abilities.js";
import { noteVisibleAbilityWrite } from "./visible-write.js";
import { verifyWrite, type WriteOutcomeVerdict } from "./write-outcome.js";
import { RecipeError } from "./runtime/recipe.js";

export type RunRecorder = (ok: boolean, notes: WayNote[], differ?: DifferResult) => Promise<void>;

interface TrackedRun {
  result: unknown;
  via: AbilityVia;
  tried: { via: AbilityVia; error: string }[];
  notes: WayNote[];
  partial?: boolean;
  /** The way whose answer was returned. */
  used?: AbilityWay;
  /** Ways whose answer no longer matched their recorded shape. */
  unverified?: { via: AbilityVia; reason: string }[];
}

interface Drifted {
  result: unknown;
  way: AbilityWay;
  why: string;
}

type WayHit =
  { result: unknown; via: AbilityVia; way: AbilityWay; partial?: boolean } | { drift: Drifted };

export async function executeRead(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  record?: RunRecorder,
): Promise<AbilityRunResult> {
  const unknown = unknownInputMessage(ability, inputs);
  if (unknown) throw new Error(unknown);
  const run = await runRead(ability, inputs, host, options, record);
  if (run.used) options.onWay?.(wayId(run.used));
  try {
    assertInputsApplied(ability, inputs, run.result);
  } catch (error) {
    if (record) await record(false, rejected(run.notes));
    throw error;
  }
  const differ = record ? await maybeDiffer(ability, inputs, host, run, options) : undefined;
  if (record) await record(true, [...run.notes, ...(differ?.notes ?? [])], differ);
  return publicRead(ability, inputs, run, options, differ);
}

function rejected(notes: WayNote[]): WayNote[] {
  return notes.map((note) => (note.ok ? { ...note, ok: false } : note));
}

export async function executeWrite(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  record: RunRecorder,
): Promise<AbilityRunResult> {
  const unknown = unknownInputMessage(ability, inputs);
  if (unknown) throw new Error(unknown);
  const key = writeKey(ability, inputs, options.key);
  const replay = await claimWriteKey(ability, key);
  if (replay) {
    const writeOutcome = writeOutcomeOf(replay.result, undefined);
    return {
      result: replay.result,
      via: "api",
      tried: [],
      writeOutcome,
      write: {
        write_status: writeOutcome.status === "done" ? "applied" : "may_have_applied",
        key,
        replayed: true,
      },
    };
  }
  try {
    return await runWrite(ability, inputs, host, options, key, record);
  } catch (error) {
    // Never clear a claim because the journal or post-effect bookkeeping failed.
    if (error instanceof AbilityWriteError && !error.outcome.possible_commit)
      await releaseWriteKey(ability, key);
    throw error;
  }
}

async function runRead(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  record: RunRecorder | undefined,
): Promise<TrackedRun> {
  const ranked = orderWays(ability, Date.now(), options.via, options.ignoreBackoff);
  const tried = [...ranked.held];
  const notes: WayNote[] = [];
  let ways = ranked.ways;
  let drift: Drifted | undefined;
  if (usesRecordRuntime(ability) && options.via !== "script") {
    const recorded = await runRecordWays({ ...ability, ways }, inputs, host, options, tried, notes);
    if (recorded && "run" in recorded) return recorded.run;
    if (recorded && "drift" in recorded) drift = recorded.drift;
    ways = recorded ? unseen(ways, notes) : nodeScripts(ways);
  }
  return runWayList(ability, ways, inputs, host, options, tried, notes, record, drift);
}

function nodeScripts(ways: AbilityWay[]): AbilityWay[] {
  return ways.filter((way) => way.kind === "script" && way.runtime === "node");
}

function unseen(ways: AbilityWay[], notes: WayNote[]): AbilityWay[] {
  const seen = new Set(notes.map((note) => wayId(note.way)));
  return ways.filter((way) => !seen.has(wayId(way)));
}

async function runWayList(
  ability: Ability,
  ways: AbilityWay[],
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
  record: RunRecorder | undefined,
  initial?: Drifted,
): Promise<TrackedRun> {
  let drift = initial;
  for (const way of ways) {
    const hit = await oneWay(ability, way, inputs, host, options, tried, notes);
    if (!hit) continue;
    if ("drift" in hit) {
      drift ??= hit.drift;
      continue;
    }
    return {
      result: hit.result,
      via: hit.via,
      used: hit.way,
      ...(hit.partial ? { partial: true } : {}),
      tried,
      notes,
      ...unverifiedField(notes),
    };
  }
  if (drift)
    return {
      result: drift.result,
      via: drift.way.kind,
      tried,
      notes,
      used: drift.way,
      ...unverifiedField(notes),
    };
  if (record) await record(false, notes);
  throw new Error(`ABILITY_FAILED: ${ability.site} ${ability.name} (${triedText(tried)})`);
}

function unverifiedField(notes: WayNote[]): Pick<TrackedRun, "unverified"> {
  const unverified = notes
    .filter((note) => note.unverified)
    .map((note) => ({ via: note.way.kind, reason: note.unverified as string }));
  return unverified.length ? { unverified } : {};
}

async function oneWay(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<WayHit | undefined> {
  if (options.via && way.kind !== options.via) return undefined;
  if (way.partial && options.complete) {
    tried.push({ via: way.kind, error: "partial way skipped; caller asked for the full result" });
    return undefined;
  }
  const unmet = needsError(way, host);
  if (unmet) {
    tried.push({ via: way.kind, error: unmet });
    return undefined;
  }
  return finishWay(ability, way, inputs, host, options, tried, notes);
}

async function finishWay(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<WayHit | undefined> {
  const started = Date.now();
  try {
    const result = await attemptReadWay(ability, way, inputs, host);
    return await judged(ability, way, result, Date.now() - started, options, tried, notes);
  } catch (error) {
    const message = messageOf(error);
    if (message.startsWith("contract:")) await noteFreshness(ability, way, message);
    notes.push({ way, ok: false, ms: Date.now() - started, error: message });
    tried.push({ via: way.kind, error: message });
    return undefined;
  }
}

/**
 * A read whose tab is gone retries once: the cell re-resolves its tab from the live list, so
 * the retry runs in a fresh tab instead of failing on the stored handle again. A second loss
 * is surfaced (and, per ability-stats, does not count toward the breaker).
 */
async function attemptReadWay(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<unknown> {
  try {
    return await attemptWay(ability, way, inputs, host);
  } catch (error) {
    if (!isTabLostError(messageOf(error))) throw error;
    return attemptWay(ability, way, inputs, host);
  }
}

async function noteFreshness(ability: Ability, way: AbilityWay, reason: string): Promise<void> {
  await queueHeal(ability.site, ability.name, wayId(way), reason).catch(() => undefined);
}

async function judged(
  ability: Ability,
  way: AbilityWay,
  result: unknown,
  ms: number,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<WayHit | undefined> {
  const blocked = unusableAnswer(ability.site, result);
  if (blocked) return noteSkip(way, blocked, ms, false, tried, notes);
  const gap = contractGap(ability, result);
  if (gap) {
    await noteFreshness(ability, way, `contract: ${gap}`);
    return noteSkip(way, `contract: ${gap}`, ms, false, tried, notes);
  }
  const mismatch = resultMismatch(ability, way, result);
  if (mismatch) return noteSkip(way, mismatch, ms, false, tried, notes);
  const why = shapeDrift(expectedShape(ability, way), result);
  if (why) return drifted(ability, way, result, ms, why, tried, notes);
  const partial = isPartial(way, result);
  if (partial && options.complete)
    return noteSkip(
      way,
      "partial result skipped; caller asked for the full result",
      ms,
      true,
      tried,
      notes,
    );
  notes.push({ way, ok: true, ms, ...learnedShape(way, result) });
  return { result, via: way.kind, way, ...(partial ? { partial: true } : {}) };
}

/** A way without a declared expectation records what its first verified answer looked like. */
function learnedShape(way: AbilityWay, result: unknown): Pick<WayNote, "shape"> {
  if (way.kind === "steps" || way.expect) return {};
  const shape = shapeOf(result);
  return shape ? { shape } : {};
}

/** A drifted way answered; it is tried, marked unverified and kept. */
async function drifted(
  ability: Ability,
  way: AbilityWay,
  result: unknown,
  ms: number,
  why: string,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<WayHit> {
  await noteFreshness(ability, way, `contract: ${why}`);
  notes.push({ way, ok: true, ms, unverified: why });
  tried.push({ via: way.kind, error: `unverified: ${why}` });
  return { drift: { result, way, why } };
}

function noteSkip(
  way: AbilityWay,
  error: string,
  ms: number,
  ok: boolean,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): undefined {
  notes.push({ way, ok, ms });
  tried.push({ via: way.kind, error });
  return undefined;
}

async function runRecordWays(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<{ run: TrackedRun } | { rejected: true } | { drift: Drifted } | undefined> {
  const started = Date.now();
  try {
    const read = await readRecords(ability, inputs, host, wantedRows(options));
    noteFailures(ability.ways, read.failures, tried, notes);
    return await judgedRecord(
      ability,
      read.via,
      read.result,
      Date.now() - started,
      options,
      tried,
      notes,
    );
  } catch (error) {
    noteRecordError(ability.ways, error, tried, notes);
    return undefined;
  }
}

async function judgedRecord(
  ability: Ability,
  via: AbilityVia,
  result: unknown,
  ms: number,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): Promise<{ run: TrackedRun } | { rejected: true } | { drift: Drifted } | undefined> {
  const way = winningWay(ability.ways, via, notes);
  if (!way) return undefined;
  const judgedWay = await judged(ability, way, result, ms, options, tried, notes);
  if (!judgedWay) return { rejected: true };
  if ("drift" in judgedWay) return { drift: judgedWay.drift };
  return {
    run: {
      result: judgedWay.result,
      via: judgedWay.via,
      used: judgedWay.way,
      ...(judgedWay.partial ? { partial: true } : {}),
      tried,
      notes,
      ...unverifiedField(notes),
    },
  };
}

function winningWay(ways: AbilityWay[], via: AbilityVia, notes: WayNote[]): AbilityWay | undefined {
  const failed = new Set(notes.filter((note) => !note.ok).map((note) => wayId(note.way)));
  return (
    ways.find((way) => way.kind === via && !failed.has(wayId(way))) ??
    ways.find((way) => way.kind === via)
  );
}

function noteFailures(
  ways: AbilityWay[],
  failures: { via: AbilityVia; error: string }[],
  tried: TrackedRun["tried"],
  notes: WayNote[],
): void {
  const pool = [...ways];
  for (const failure of failures) {
    tried.push(failure);
    const index = pool.findIndex((way) => way.kind === failure.via);
    const way = index >= 0 ? pool.splice(index, 1)[0] : undefined;
    if (way) notes.push({ way, ok: false, ms: 0, error: failure.error });
  }
}

function noteRecordError(
  ways: AbilityWay[],
  error: unknown,
  tried: TrackedRun["tried"],
  notes: WayNote[],
): void {
  if (error instanceof RecipeError) {
    noteFailures(
      ways,
      error.attempts.map((attempt) => ({
        via: viaFromStrategy(attempt.strategy),
        error: attempt.error ?? "failed",
      })),
      tried,
      notes,
    );
    return;
  }
  tried.push({ via: "api", error: messageOf(error) });
}

function viaFromStrategy(strategy: string): AbilityVia {
  if (strategy === "collect") return "page";
  if (strategy === "workflow") return "steps";
  if (strategy === "script") return "script";
  return "api";
}

async function maybeDiffer(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  run: TrackedRun,
  options: AbilityRunOptions,
): Promise<DifferResult | undefined> {
  const stats = ability.stats ?? { runs: 0, failures: 0 };
  if (!shouldDiffer(stats, options.differ)) return undefined;
  const used = run.used;
  const other = used ? oracleFor(ability.ways, used) : undefined;
  if (!used || !other || inBackoff(stats.ways?.[wayId(other)], Date.now())) return undefined;
  if (needsError(other, host)) return undefined;
  return compareWays(used, other, run.result, (way) => attemptWay(ability, way, inputs, host));
}

function publicRead(
  ability: Ability,
  inputs: Record<string, unknown>,
  run: TrackedRun,
  options: AbilityRunOptions,
  differ: DifferResult | undefined,
): AbilityRunResult {
  const result = paged(ability, inputs, run.result, options);
  return {
    result,
    via: run.via,
    tried: run.tried,
    ...(run.partial ? { partial: true } : {}),
    ...(run.unverified?.length ? { unverified: run.unverified } : {}),
    ...(differ?.stale ? { stale: true, ...(differ.why ? { staleWhy: differ.why } : {}) } : {}),
  };
}

function paged(
  ability: Ability,
  inputs: Record<string, unknown>,
  result: unknown,
  options: AbilityRunOptions,
): unknown {
  if (options.limit === undefined && options.cursor === undefined) return result;
  return pageOf(ability, inputs, result, options);
}

function pageOf(
  ability: Ability,
  inputs: Record<string, unknown>,
  result: unknown,
  options: AbilityRunOptions,
): AbilityPage {
  const key = (ability.options.recordMapping as { key?: string } | undefined)?.key;
  return pageRows(rowsOf(result) ?? [result], {
    ...(options.limit ? { limit: options.limit } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
    ...(key ? { key } : {}),
    inputs,
    origin: ability.site,
  });
}

function wantedRows(options: AbilityRunOptions): number | undefined {
  if (options.limit === undefined || options.cursor) return undefined;
  return options.limit + 1;
}

/**
 * A write tries its ways in stored order only while nothing may have applied: once a way fails
 * after its commit step started, the runner stops instead of trying another way.
 */
async function runWrite(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  key: string,
  record: RunRecorder,
): Promise<AbilityRunResult> {
  const tried: TrackedRun["tried"] = [];
  const notes: WayNote[] = [];
  let last: WriteOutcome | undefined;
  for (const [index, way] of ability.ways.entries()) {
    const progress: AbilityWriteProgress = {
      reachedCommit: false,
      returnedEffects: 0,
      checkpoint: (cursor) =>
        checkpointAbilityStep(ability, key, { ...cursor, id: "way:" + index + ":" + cursor.id }),
    };
    const hit = await oneWrite(ability, way, inputs, host, options, tried, notes, progress);
    if (hit.done) return appliedWrite(ability, inputs, host, hit.run, tried, key, notes, record);
    if (hit.outcome) last = hit.outcome;
    if (last?.possible_commit) break;
  }
  return failedWrite(ability, tried, notes, last, record);
}

async function oneWrite(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
  tried: TrackedRun["tried"],
  notes: WayNote[],
  progress: AbilityWriteProgress,
): Promise<
  | { done: true; run: { result: unknown; via: AbilityVia } }
  | { done: false; outcome?: WriteOutcome }
> {
  if (options.via && way.kind !== options.via) return { done: false };
  const unmet = needsError(way, host);
  if (unmet) {
    tried.push({ via: way.kind, error: unmet });
    return { done: false };
  }
  return attemptWrite(ability, way, inputs, host, tried, notes, progress);
}

async function attemptWrite(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  tried: TrackedRun["tried"],
  notes: WayNote[],
  progress: AbilityWriteProgress,
): Promise<
  { done: true; run: { result: unknown; via: AbilityVia } } | { done: false; outcome: WriteOutcome }
> {
  const started = Date.now();
  if (way.kind !== "api") noteVisibleAbilityWrite(ability.site, ability.name);
  try {
    const result = await attemptWriteWay(ability, way, inputs, host, progress);
    notes.push({ way, ok: true, ms: Date.now() - started });
    return { done: true, run: { result, via: way.kind } };
  } catch (error) {
    notes.push({ way, ok: false, ms: Date.now() - started, error: messageOf(error) });
    tried.push({ via: way.kind, error: messageOf(error) });
    return {
      done: false,
      outcome:
        progress.returnedEffects > 0
          ? {
              code: "outcome_unknown",
              write_status: "may_have_applied",
              possible_commit: true,
              retry: "never",
            }
          : classifyFailure(error, progress.reachedCommit, commitReceipt(error)),
    };
  }
}

/**
 * A write retries a lost tab only while nothing may have committed: once its commit step
 * started, a lost tab ends the attempt instead of risking the change twice.
 */
async function attemptWriteWay(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress: AbilityWriteProgress,
): Promise<unknown> {
  try {
    return await attemptWay(ability, way, inputs, host, progress);
  } catch (error) {
    if (!isTabLostError(messageOf(error)) || progress.reachedCommit) throw error;
    return attemptWay(ability, way, inputs, host, progress);
  }
}

async function appliedWrite(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  run: { result: unknown; via: AbilityVia },
  tried: TrackedRun["tried"],
  key: string,
  notes: WayNote[],
  record: RunRecorder,
): Promise<AbilityRunResult> {
  const implicit = implicitWriteKey(key);
  if (!implicit)
    await recordWriteKey(ability, key, { write_status: "applied", result: run.result });
  await record(true, notes);
  const check = await confirmWrite(ability, inputs, host);
  const outcome = writeOutcomeOf(run.result, check);
  // An implicit call that gave no proof remains fenced. Do not persist its page result.
  if (implicit && outcome.status !== "unknown")
    await recordWriteKey(ability, key, { write_status: "applied" });
  return {
    result: run.result,
    via: run.via,
    tried,
    writeOutcome: outcome,
    write: {
      write_status: "applied",
      possible_commit: true,
      ...(!implicitWriteKey(key) ? { key } : {}),
    },
    ...(check ? { readBack: { ok: check.ok, missing: check.missing } } : {}),
  };
}

/** The signals a landed write already produced decide done, not_done or unknown, with no model. */
function writeOutcomeOf(
  result: unknown,
  check: { ok: boolean; missing: string[] } | undefined,
): WriteOutcomeVerdict {
  const status = httpStatusOf(result);
  return verifyWrite({
    body: result,
    ...(status !== undefined ? { status } : {}),
    ...(check ? { readBack: check } : {}),
  });
}

/** A response-shaped result often carries the request's own status. */
function httpStatusOf(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const value = record[key];
    if (typeof value === "number" && value >= 100 && value <= 599) return value;
  }
  const response = record.response;
  if (response && typeof response === "object") {
    const nested = (response as Record<string, unknown>).status;
    if (typeof nested === "number" && nested >= 100 && nested <= 599) return nested;
  }
  return undefined;
}

async function confirmWrite(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<{ ok: boolean; missing: string[] } | undefined> {
  const rule = readBackOf(ability);
  if (!rule) return undefined;
  const check = await readBack(
    rule,
    inputs,
    (name, values) => readAbilityResult(ability, name, values, host),
    fill,
  );
  return { ok: check.ok, missing: check.missing };
}

async function readAbilityResult(
  ability: Ability,
  name: string,
  values: Record<string, unknown>,
  host: AbilityHost,
): Promise<unknown> {
  const { runAbility } = await import("./abilities.js");
  return (await runAbility(ability.site, name, values, { host })).result;
}

async function failedWrite(
  ability: Ability,
  tried: TrackedRun["tried"],
  notes: WayNote[],
  last: WriteOutcome | undefined,
  record: RunRecorder,
): Promise<never> {
  await record(false, notes);
  const outcome = last ?? failedOutcome();
  // The last durable checkpoint is already unresolved. Do not overwrite it on failure.
  const readBack = outcome.possible_commit ? ` ${READ_BACK_NOTE}` : "";
  throw new AbilityWriteError(
    `ABILITY_FAILED: ${ability.site} ${ability.name} (${triedText(tried)})${readBack}`,
    outcome,
  );
}

function failedOutcome(): WriteOutcome {
  return {
    code: "execution_failed",
    write_status: "not_attempted",
    possible_commit: false,
    retry: "same_key",
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function triedText(tried: { via: AbilityVia; error: string }[]): string {
  return tried.map((item) => `${item.via}: ${item.error}`).join("; ") || "no way matched";
}
