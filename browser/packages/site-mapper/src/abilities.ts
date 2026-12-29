// One named thing doable on a site, read or write, with the ways to do it tried in order: the
// site's API, a replayed step list, code, or a page collector. Abilities replace the old recipe,
// action, workflow, skill and site-tool stores; site notes hold facts that are not callable.

import { assertNoProtectedAnswer } from "./protected-marker.js";
import { mkdir, readdir, readFile, rename } from "node:fs/promises";
import { withResultAsserts, type AbilityAssert } from "./ability-assert.js";
import { defaultHost } from "./ability-attempt.js";
import { checkAbilityInputs } from "./ability-inputs.js";
import { testedAbility, untestedWays, withTested, type AbilityTested } from "./ability-digest.js";
import { abilityDirectory, abilitySlug } from "./ability-files.js";
import { syncSiteOps } from "./site-ops-sync.js";
import { takeHealReceipt, type HealReceipt } from "./ability-heal.js";
import { versionedSave } from "./ability-heal-receipt.js";
import { rewindForAbility, type Rewind } from "./rewind.js";
import { runReceipt } from "./run-receipt.js";
import { executeRead, executeWrite, type RunRecorder } from "./ability-run.js";
import {
  assertNoToken,
  assertOutput,
  assertReadIsSafe,
  requestedFields,
} from "./ability-quality.js";
import { abilityWrites, kindFromWrites, type AbilityWrite } from "./ability-effects.js";
import { inferAbilityInputs, type AbilityDemonstration } from "./ability-infer.js";
import { scrubAbility, type AbilityScrub, type ScrubMark } from "./ability-scrub.js";
import {
  contractBreaks,
  contractWarnings,
  testAbilityCases,
  unusedInputs,
  type AbilityTest,
  type AbilityTestReport,
} from "./ability-contract.js";
import type { DifferResult } from "./ability-differ.js";
import {
  preconditionError,
  type AbilityPostcondition,
  type AbilityPrecondition,
} from "./ability-guard.js";
import {
  proveSave,
  withSamples,
  type AbilitySample,
  type ProbeResult,
} from "./ability-save-test.js";
import {
  liveWayStats,
  resetWayBackoffs,
  withRunStats,
  type AbilityWayStats,
  type WayNote,
} from "./ability-stats.js";
import { join } from "node:path";
import type { AbilityCheck } from "./ability-records.js";
import type { ReadBack, WriteOutcome } from "./ability-writes.js";
import type { WriteOutcomeVerdict } from "./write-outcome.js";
import {
  builtinAbilities,
  builtinSites,
  builtinWay,
  detectBuiltinShadows,
  hasBuiltinAbility,
  type BuiltinShadowInfo,
} from "./builtin-abilities.js";
import { loadModel, siteDir, siteName, writeAtomic } from "./registry.js";
import type { CollectRecipe, RecipePagination } from "./recipes.js";
import type { Json } from "./types.js";
export {
  acceptSiteNote,
  factsFromText,
  readSiteFacts,
  readSiteNotes,
  renderSiteNotes,
  saveSiteNote,
  writeSiteNotes,
  type SiteNote,
  type SiteNoteKind,
} from "./site-notes.js";

export type AbilityKind = "read" | "write";
export type AbilityCreatedBy = "agent" | "user" | "import" | "builtin";
export type AbilityVia = "api" | "steps" | "script" | "page";

/** The answer a way accepted last time: required fields and types, and where its list lives. */
export interface AbilityWayExpect {
  /** A JSON Schema of the body. Values are never compared, only recorded fields and types. */
  shape?: Record<string, unknown>;
  /** JSON pointer to the list the way returns. A missing list is drift. An empty one is not shape drift. */
  list?: string;
}

export interface AbilityApiStep {
  operation: string;
  params?: Record<string, unknown>;
  /** Click/call only changes a choice that spends nothing until a later step commits. */
  settings?: true;
}

export interface AbilityWayApi {
  kind: "api";
  /** This way returns part of the contract (the visible page, not every row). */
  partial?: boolean;
  /** One operation. */
  operation?: string;
  /** A chain of operations; later steps may map values from inputs/earlier steps. */
  operations?: AbilityApiStep[];
  open?: string;
  params?: Record<string, unknown>;
  paging?: RecipePagination;
  records?: { find: { exists: string[] } };
  write?: Record<string, unknown>;
  input?: Json;
  /** Write abilities: index of the operation that applies the change (default: the last). */
  commit?: number;
  /** The shape this way's answer must keep. Absent: learned from its first success. */
  expect?: AbilityWayExpect;
  /** A literal secret was removed from this way when it was saved. */
  redacted?: true;
  /** Values a later step takes from an earlier response, as `steps.<i>.<path>`. */
  refs?: AbilityReference[];
}

/** A param value taken from an earlier step's answer rather than from the caller. */
export interface AbilityReference {
  step: number;
  param: string;
  /** The pointer it was read from, e.g. `steps.0.items.0.id`. */
  from: string;
}

export interface AbilityWaySteps {
  kind: "steps";
  /** This way returns part of the contract (the visible page, not every row). */
  partial?: boolean;
  /** A saved workflow definition, or its name for the host's workflow store. */
  workflow?: unknown;
  name?: string;
  params?: Record<string, unknown>;
  steps?: unknown[];
  /** Write abilities: index of the step that applies the change (default: the last). */
  commit?: number;
  /** A literal secret was removed from this way when it was saved. */
  redacted?: true;
}

export interface AbilityWayScript {
  kind: "script";
  /** This way returns part of the contract (the visible page, not every row). */
  partial?: boolean;
  code: string;
  runtime: "node" | "page";
  input?: Json;
  /** The shape this way's answer must keep. Absent: learned from its first success. */
  expect?: AbilityWayExpect;
  /** A literal secret was removed from this way when it was saved. */
  redacted?: true;
}

export interface AbilityWayPage {
  kind: "page";
  /** This way returns part of the contract (the visible page, not every row). */
  partial?: boolean;
  collect?: CollectRecipe;
  url?: string;
  extractor?: unknown;
  /** The shape this way's answer must keep. Absent: learned from its first success. */
  expect?: AbilityWayExpect;
  /** A literal secret was removed from this way when it was saved. */
  redacted?: true;
}

export type AbilityWay = AbilityWayApi | AbilityWaySteps | AbilityWayScript | AbilityWayPage;

export interface AbilityOptions {
  paging?: RecipePagination;
  recordMapping?: Record<string, unknown>;
  dryRun?: boolean;
  /** Rules a read's rows must satisfy when the caller passed the input. */
  checks?: AbilityCheck[];
  /** Result checks derived at save. An empty list or null where the saved answer had data fails the way. */
  asserts?: AbilityAssert[];
  /** Write abilities: a read run afterwards to confirm the change. */
  readBack?: ReadBack;
  /** Old fields with no dedicated home live here (write receipts, render, thread, derive…). */
  [key: string]: unknown;
}

export interface AbilityStats {
  runs: number;
  failures: number;
  lastOkAt?: string;
  lastUsedAt?: string;
  /** Keyed by way id (`kind` plus a hash of the way). Absent means stored order. */
  ways?: Record<string, AbilityWayStats>;
  /** A second way disagreed with the one that served the result. */
  stale?: boolean;
  staleWhy?: string;
  lastDifferAt?: string;
}

/** A stored value that was a secret, and what the saver did about it. Never a permission gate. */
export interface AbilityScrubbed {
  at: string;
  where: "way" | "test" | "ability";
  via?: AbilityVia;
  what: string;
  /** The way or test is no longer stored: the secret was its whole request. */
  dropped: boolean;
  reason: "secret" | "personal";
}

export type { AbilityPostcondition, AbilityPrecondition, AbilityWayStats };

export interface Ability {
  name: string;
  site: string;
  description?: string;
  kind: AbilityKind;
  /** read, write or irreversible. Wins over the guess from the name and description. */
  effect?: "read" | "write" | "irreversible";
  inputs: Record<string, unknown>;
  /** JSON Schema of the result (its properties are the fields callers may rely on). */
  outputs?: Record<string, unknown>;
  ways: AbilityWay[];
  /** Cases `testAbility` runs: inputs and values the result must contain. */
  tests?: AbilityTest[];
  /** Per-way test results, keyed by the way's content digest; an edited way is untested again. */
  tested?: Record<string, AbilityTested>;
  /** What must be true before a run, checked when the host can answer. */
  preconditions?: AbilityPrecondition;
  /** Writes: the read-back that confirms the change. `options.readBack` still works. */
  postcondition?: AbilityPostcondition;
  options: AbilityOptions;
  stats: AbilityStats;
  createdBy: AbilityCreatedBy;
  /** The old store it came from: recipe, action, workflow, tool, pageTool, skill, pack, route. */
  sourceKind?: string;
  /** Promoted from a route. */
  promoted?: boolean;
  /** Inputs and references inferred from the run that saved this ability. */
  inferred?: { at: string; inputs: string[]; references: string[] };
  /** Secret values removed when the ability was saved, and the way or test each came from. */
  scrubbed?: AbilityScrubbed[];
  /** What the ways change, as an inventory. Never a permission gate. */
  writes?: AbilityWrite[];
  /** Counted from 1: the first save is v1, each save that changes the content is the next. */
  version?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AbilityRunResult {
  result: unknown;
  via: AbilityVia;
  tried: { via: AbilityVia; error: string }[];
  /** Writes: how the call left the site, and the key it ran under. */
  write?: Partial<WriteOutcome> & { key?: string; replayed?: boolean };
  /** Steps that ran on a renamed control (the page drifted, the match was still unique). */
  adapted?: AdaptedStep[];
  /** Writes: whether the change reached the site, from the response and any read-back. */
  writeOutcome?: WriteOutcomeVerdict;
  /** Writes with readBack: whether the site shows the change. */
  readBack?: { ok: boolean; missing: string[] };
  /** The way that ran only had part of the contract. */
  partial?: boolean;
  /** Ways whose answer no longer matched the shape they recorded. The result may be one of them. */
  unverified?: { via: AbilityVia; reason: string }[];
  /** A second way disagreed; the ability is marked stale. */
  stale?: boolean;
  staleWhy?: string;
  /** A repair since the last run: which version replaced which. Returned once. */
  healed?: HealReceipt;
  /** Writes: how to take the change back, when the site's opposite action is known. */
  rewind?: Rewind;
  /** Served by a compiled way (the site's API): no page, no model. */
  compiled?: boolean;
  /** How long the run took. */
  elapsedMs?: number;
  /** `graft mcp <site>`: the one line that serves this site's tools to another agent. */
  mcpCommand?: string;
  /** `0.4s · no model · API` */
  receipt?: string;
}

export interface AbilityRunOptions {
  via?: AbilityVia;
  host?: AbilityHost;
  /** Writes: stable key for one deliberate invocation; unresolved effects are not retried. */
  key?: string;
  /** Lists: rows per page; the result becomes {items, next_cursor, has_more}. */
  limit?: number;
  /** Lists: next_cursor from the previous page. */
  cursor?: string;
  /** Skip ways that only return part of the contract. */
  complete?: boolean;
  /** Also run a second way and compare. Reads do this on their own every eighth run. */
  differ?: boolean;
  /** Run ways held in retry backoff anyway (`abilities test` sets this). */
  ignoreBackoff?: boolean;
  /** Internal: called with the winning way's id, for the per-way test record. */
  onWay?: (way: string) => void;
}

/** A saved step that ran on a renamed control: the saved target, and the control it used. */
export interface AdaptedStep {
  from: { role?: string; name?: string };
  to: { role?: string; name?: string };
}

export interface AbilityHost {
  call?: (operation: string, params: Record<string, unknown>) => Promise<unknown>;
  write?: (operation: string, params: Record<string, unknown>) => Promise<unknown>;
  open?: (url: string) => Promise<void>;
  collect?: (input: CollectRecipe & { url?: string }) => Promise<unknown>;
  script?: (code: string, input: unknown) => Promise<unknown>;
  workflow?: (input: {
    name?: string;
    workflow?: unknown;
    inputs: Record<string, unknown>;
  }) => Promise<unknown>;
  resolveOperation?: (wanted: string) => string | undefined;
  /** When present, a precondition of `signedIn` is checked before the run. */
  signedIn?: () => Promise<boolean>;
  /** When present, a precondition of `pageType` is checked before the run. */
  pageType?: () => Promise<string | undefined>;
  /** Steps ways: the controls on the page, so fallbacks can resolve. */
  controls?: () => Promise<{ role?: string; name?: string; css?: string; text?: string }[]>;
  /** Steps ways: told when a step matched a renamed control instead of its saved one. */
  noteAdapted?: (step: AdaptedStep) => void;
  /** Steps ways: act on the control a fallback resolved. */
  act?: (step: {
    kind: string;
    args?: string[];
    target?: { role?: string; name?: string; css?: string; text?: string };
  }) => Promise<unknown>;
  /** Closes the tabs this host opened for the run (never the user's); called once it ends. */
  release?: () => Promise<void>;
}

const TRASH = "trash";
const NAME = /^[a-z0-9][a-z0-9 _.-]{0,80}$/i;

export { abilityDirectory, abilitySlug };

export async function listAbilities(site: string): Promise<Ability[]> {
  const folder = abilityDirectory(site);
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) =>
    file.endsWith(".json"),
  );
  const abilities = (
    await Promise.all(files.map((file) => readAbilityFile(join(folder, file))))
  ).filter((ability): ability is Ability => !!ability);
  // Built-in abilities come with Graft; a stored one of the same name replaces it.
  const stored = new Set(abilities.map((ability) => ability.name));
  return [
    ...abilities,
    ...builtinAbilities(site).filter((ability) => !stored.has(ability.name)),
  ].sort((left, right) => left.name.localeCompare(right.name));
}

export async function readAbility(site: string, name: string): Promise<Ability | undefined> {
  const direct = await readAbilityFile(join(abilityDirectory(site), abilitySlug(name) + ".json"));
  if (direct) return direct;
  return (await listAbilities(site)).find((ability) => ability.name === name);
}

async function readAbilityFile(path: string): Promise<Ability | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Ability;
    if (!value || typeof value.name !== "string" || !Array.isArray(value.ways)) return undefined;
    // Hand-written or older files may leave out options and inputs; every reader expects them.
    return {
      ...value,
      options: value.options ?? {},
      inputs: value.inputs ?? { type: "object", properties: {} },
    };
  } catch {
    return undefined;
  }
}

export interface SaveAbilityOptions {
  replace?: boolean;
  /** Allow a replacement that drops or retypes an input, or drops an output field. */
  breaking?: boolean;
  /** Skip the caller-contract checks (run stats and migrations). */
  check?: boolean;
  /** Run stored cases with this host before writing. */
  host?: AbilityHost;
  /** Run stored cases with the default host before writing. */
  test?: boolean;
  /** Inputs and result from the run that produced this ability. Recorded as the first test when none were passed. */
  sample?: AbilitySample;
  /** Other public samples (other store, region, template, empty state), one case each, capped at eight. */
  samples?: readonly AbilitySample[];
  /** The run itself: typed values and step answers, for inferring inputs and references. */
  demonstration?: AbilityDemonstration;
  /** Session, auth and CSRF values the run saw; a way that stores one verbatim is refused. */
  liveTokens?: readonly string[];
}

export async function saveAbility(
  ability: Ability,
  options: SaveAbilityOptions = {},
): Promise<{
  ability: Ability;
  path: string;
  warnings: string[];
  tests?: AbilityTestReport;
  inferred?: { inputs: string[]; references: string[] };
  scrubbed?: ScrubMark[];
  /** This save repaired a drifted ability: which version replaced which. */
  healed?: HealReceipt;
}> {
  const {
    ability: prepared,
    site,
    name,
    path,
    existing,
    scrub,
  } = await prepareSave(ability, options);
  const drafted = withResultAsserts(
    withSamples(
      {
        ...prepared,
        name,
        site,
        stats: liveWayStats(prepared.stats ?? { runs: 0, failures: 0 }, prepared.ways),
        createdAt: prepared.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      options.sample,
      options.samples,
    ),
    options.sample,
  );
  if (options.check !== false) lintSamples(drafted, options);
  const tests = await proveOnSave(drafted, existing, options);
  const testedNow = withTested(drafted, existing, tests?.ways);
  const next = { ...testedNow, updatedAt: new Date().toISOString() };
  const inferred = inferredOf(prepared);
  const { ability: saved, healed } = await versionedSave(site, existing, next);
  await writeAtomic(path, JSON.stringify(saved, null, 2) + "\n");
  await syncSiteOps(site);
  const shadowWarning =
    options.check !== false && saved.createdBy !== "builtin" && hasBuiltinAbility(site, saved.name)
      ? [
          `override warning: stored ability "${saved.name}" shadows built-in ${site}/${saved.name}; run "graft abilities reset ${site} ${saved.name} --builtin" to restore the built-in`,
        ]
      : [];
  const warnings =
    options.check === false
      ? []
      : [...contractWarnings(saved), ...scrubWarnings(scrub.marks), ...shadowWarning];
  return {
    ability: saved,
    path,
    warnings,
    ...(healed ? { healed } : {}),
    ...(tests ? { tests } : {}),
    ...(inferred ? { inferred } : {}),
    ...(scrub.marks.length ? { scrubbed: scrub.marks } : {}),
  };
}

interface PreparedSave {
  ability: Ability;
  site: string;
  name: string;
  path: string;
  existing: Ability | undefined;
  scrub: AbilityScrub;
}

/** Infers, scrubs, inventories and applies the caller contract before anything is written. */
async function prepareSave(ability: Ability, options: SaveAbilityOptions): Promise<PreparedSave> {
  if (options.check !== false) assertNoToken(ability, options.liveTokens);
  assertNoProtectedAnswer(ability.name || "ability", { ways: ability.ways, tests: ability.tests });
  const scrub = scrubAbility(withInferred(ability, options), undefined, {
    keepLast: options.check === false,
  });
  if (scrub.refused) throw new Error(scrub.refused);
  const prepared = scrub.ability;
  const site = siteName(prepared.site);
  const name = validAbilityName(prepared.name);
  if (options.check !== false) await addWrites(prepared, site);
  validateAbility({ ...prepared, name, site });
  await mkdir(abilityDirectory(site), { recursive: true });
  const path = join(abilityDirectory(site), abilitySlug(name) + ".json");
  const existing = await readAbilityFile(path);
  if (existing && options.replace === false)
    throw new Error(`ABILITY_EXISTS: ${site} already has ${name}`);
  // Classify after the contract check. A caller who says "read" over a stored read, while the
  // way posts, is saved as a write — that is not the "read became a write" refusal, which still
  // applies when the caller themselves changes a stored read's kind to write. A stats save
  // (check: false) keeps the kind it was given.
  if (options.check !== false) {
    checkContract(prepared, existing, options);
    prepared.kind = kindFromWrites(prepared);
    assertReadIsSafe(prepared);
  }
  return { ability: prepared, site, name, path, existing, scrub };
}

function scrubWarnings(marks: ScrubMark[]): string[] {
  return marks.map((mark) => {
    if (mark.dropped)
      return `${mark.what} was dropped: it carried a secret, so nothing private is stored`;
    if (mark.reason === "secret")
      return `${mark.what}: the secret was kept out of the saved tool and will be asked for at run time`;
    return `${mark.what}: personal data was redacted from the saved tool`;
  });
}

/** Fills examples and templates input values from the run, when the caller provided one. */
function withInferred(ability: Ability, options: SaveAbilityOptions): Ability {
  const demonstration = options.demonstration ?? {};
  const inputs = { ...(options.sample?.inputs ?? {}), ...(demonstration.inputs ?? {}) };
  const worth =
    Object.keys(inputs).length > 0 ||
    demonstration.typed?.length ||
    demonstration.responses?.length;
  if (!worth) return ability;
  return inferAbilityInputs(ability, { ...demonstration, inputs }).ability;
}

function inferredOf(ability: Ability): { inputs: string[]; references: string[] } | undefined {
  return ability.inferred
    ? { inputs: ability.inferred.inputs, references: ability.inferred.references }
    : undefined;
}

/** The writes each way performs, from the site model when it has one. Inventory only. */
async function addWrites(ability: Ability, site: string): Promise<void> {
  const model = await loadModel(site).catch(() => undefined);
  const writes: AbilityWrite[] = abilityWrites(ability, model);
  if (writes.length) ability.writes = writes;
  else delete ability.writes;
}

/** The run's own answers must have every requested field filled with a plausible value. */
function lintSamples(ability: Ability, options: SaveAbilityOptions): void {
  const results = [options.sample, ...(options.samples ?? [])]
    .filter((item) => item?.result !== undefined)
    .map((item) => item?.result);
  if (results.length) assertOutput(ability.name, results, requestedFields(ability));
}

/** Runs cases before the write. A throw leaves the file, and its ways, untouched. */
async function proveOnSave(
  ability: Ability,
  existing: Ability | undefined,
  options: SaveAbilityOptions,
): Promise<AbilityTestReport | undefined> {
  if (options.check === false) return undefined;
  const host = options.host ?? (options.test ? defaultHost(ability.site) : undefined);
  if (!host) return undefined;
  return proveSave(ability, existing, (probe, inputs) => probeAbility(probe, inputs, host));
}

async function probeAbility(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<ProbeResult> {
  let way: string | undefined;
  const result = await executeRead(ability, inputs, host, {
    onWay: (used) => {
      way = used;
    },
  });
  return { result: result.result, ...(way ? { way } : {}) };
}

function checkContract(
  ability: Ability,
  existing: Ability | undefined,
  options: SaveAbilityOptions,
): void {
  if (ability.createdBy === "agent") {
    const unused = unusedInputs(ability);
    if (unused.length)
      throw new Error(
        `ABILITY_INPUT_UNUSED: ${ability.name} declares ${unused.join(", ")} but no way uses it; ` +
          'use it, drop it, or say "By design:" in its description',
      );
  }
  if (!existing || options.breaking) return;
  const breaks = contractBreaks(existing, ability);
  if (breaks.length)
    throw new Error(
      `ABILITY_CONTRACT_WEAKENED: ${ability.name}: ${breaks.join("; ")}. Callers rely on these; ` +
        "keep them, save under a new name, or pass breaking: true",
    );
}

export async function createAbility(
  ability: Omit<Ability, "name" | "site" | "stats" | "createdAt" | "updatedAt"> & {
    name: string;
    site: string;
  },
): Promise<{ ability: Ability; path: string; warnings: string[] }> {
  const base = validAbilityName(ability.name);
  let name = base;
  for (let index = 2; await readAbility(ability.site, name); index++) name = `${base}-${index}`;
  return saveAbility({
    ...ability,
    name,
    site: siteName(ability.site),
    stats: { runs: 0, failures: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

/** Clears a tripped way breaker without forgetting the ability (runs, latency, shapes stay). */
export async function resetAbilityStats(site: string, name: string): Promise<Ability | undefined> {
  const ability = await readAbility(site, name);
  if (!ability || ability.createdBy === "builtin") return ability;
  const stats = resetWayBackoffs(ability.stats ?? { runs: 0, failures: 0 });
  const saved = await saveAbility(
    { ...ability, stats, updatedAt: new Date().toISOString() },
    { check: false },
  );
  return saved.ability;
}

/** Moves an ability to trash/; nothing is hard-deleted. */
export async function trashAbility(
  site: string,
  name: string,
  reason = "maintenance",
): Promise<boolean> {
  const ability = await readAbility(site, name);
  if (!ability) return false;
  const folder = join(siteDir(siteName(site)), TRASH);
  await mkdir(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(folder, `${abilitySlug(ability.name)}-${stamp}.json`);
  await writeAtomic(
    path,
    JSON.stringify({ ...ability, trashedAt: new Date().toISOString(), reason }, null, 2) + "\n",
  );
  await rename(
    join(abilityDirectory(site), abilitySlug(ability.name) + ".json"),
    join(abilityDirectory(site), "." + abilitySlug(ability.name) + "." + stamp + ".deleted"),
  );
  await syncSiteOps(site);
  return true;
}

/** Five failures with no success in 14 days, or 60 days unused, moves an ability to trash. */
export async function maintainAbilities(
  site: string,
  now = new Date(),
): Promise<{ trashed: string[] }> {
  const trashed: string[] = [];
  const day = 86_400_000;
  for (const ability of await listAbilities(site)) {
    const lastOk = ability.stats.lastOkAt ? Date.parse(ability.stats.lastOkAt) : undefined;
    const lastUsed = ability.stats.lastUsedAt
      ? Date.parse(ability.stats.lastUsedAt)
      : Date.parse(ability.createdAt);
    const failing =
      ability.stats.failures >= 5 && (lastOk === undefined || now.getTime() - lastOk > 14 * day);
    const unused = Number.isFinite(lastUsed) && now.getTime() - lastUsed > 60 * day;
    if (!failing && !unused) continue;
    if (await trashAbility(site, ability.name, failing ? "failing" : "unused"))
      trashed.push(ability.name);
  }
  return { trashed };
}

export async function runAbility(
  site: string,
  name: string,
  given: Record<string, unknown> = {},
  options: AbilityRunOptions = {},
): Promise<AbilityRunResult> {
  const ability = withBuiltinWay(await readAbility(site, name), given);
  if (!ability) throw new Error(`ABILITY_UNKNOWN: ${siteName(site)} has no ability ${name}`);
  // Checked before any way runs or any write key is claimed.
  const inputs = checkAbilityInputs(ability, given);
  const started = Date.now();
  const adapted: AdaptedStep[] = [];
  const host: AbilityHost = {
    ...(options.host ?? defaultHost(site)),
    noteAdapted: (step) => adapted.push(step),
  };
  const run = await withReleasedTabs(host, () => executeAbility(ability, inputs, host, options));
  return {
    ...run,
    ...(adapted.length ? { adapted } : {}),
    ...(await runExtras(ability, inputs, run, Date.now() - started)),
  };
}

async function executeAbility(
  ability: Ability,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  options: AbilityRunOptions,
): Promise<AbilityRunResult> {
  const blocked = await preconditionError(ability, host);
  if (blocked) throw new Error(blocked);
  const record: RunRecorder = (ok, notes, differ) => recordAbilityRun(ability, ok, notes, differ);
  return ability.kind === "write"
    ? executeWrite(ability, inputs, host, options, record)
    : executeRead(ability, inputs, host, options, record);
}

/** Runs `work`, then closes the tabs the host opened for it, whether it answered or threw. */
export async function withReleasedTabs<T>(host: AbilityHost, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await host.release?.().catch(() => undefined);
  }
}

/** What a finished run adds: the receipt, a repair since the last run, and how to undo a write. */
async function runExtras(
  ability: Ability,
  inputs: Record<string, unknown>,
  run: AbilityRunResult,
  elapsedMs: number,
): Promise<Partial<AbilityRunResult>> {
  const healed = await takeHealReceipt(ability.site, ability.name).catch(() => undefined);
  const applied = ability.kind === "write" && run.write?.write_status === "applied";
  const rewind = applied
    ? await rewindForAbility(ability, inputs).catch(() => undefined)
    : undefined;
  return {
    ...runReceipt(ability.site, run.via, elapsedMs),
    ...(healed ? { healed } : {}),
    ...(rewind ? { rewind } : {}),
  };
}

/** Runs an ability's stored test cases and reports failures and constant output. */
export async function testAbility(
  site: string,
  name: string,
  options: { host?: AbilityHost; force?: boolean } = {},
): Promise<AbilityTestReport> {
  const ability = await readAbility(site, name);
  if (!ability) throw new Error(`ABILITY_UNKNOWN: ${siteName(site)} has no ability ${name}`);
  if (ability.kind === "write")
    throw new Error(`ABILITY_TEST_WRITE: ${name} writes; its cases would change the site`);
  // A passing live test is cached against the way's normalized code digest: comments and
  // whitespace do not change it, so an unchanged ability spends no live call.
  if (ability.tests?.length && !options.force && untestedWays(ability).length === 0)
    return { ok: true, cases: [], constant: false, skipped: true, ways: [] };
  const ways = new Set<string>();
  const report = await testAbilityCases(ability, async (inputs) => {
    const runOptions = {
      ...(options.host ? { host: options.host } : {}),
      ignoreBackoff: true,
      onWay: (used: string) => {
        ways.add(used);
      },
    };
    return (await runAbility(site, name, inputs, runOptions)).result;
  });
  // The result stays keyed to the content that ran; only the ways that answered are proven, and
  // a later edit makes them untested again.
  if (ability.tests?.length) {
    const current = (await readAbility(site, name)) ?? ability;
    await saveAbility(testedAbility(current, report.ok, undefined, [...ways]), { check: false });
  }
  return report;
}
/** A built-in ability runs the code written for these inputs. */
export function withBuiltinWay(
  ability: Ability | undefined,
  inputs: Record<string, unknown>,
): Ability | undefined {
  if (ability?.createdBy !== "builtin") return ability;
  const way = builtinWay(ability.site, ability.name, inputs);
  return way ? { ...ability, ways: [way] } : ability;
}

async function recordAbilityRun(
  ability: Ability,
  ok: boolean,
  notes: WayNote[] = [],
  differ?: DifferResult,
): Promise<void> {
  // Built-in abilities are not stored: saving their stats would freeze a copy that shadows them.
  if (ability.createdBy === "builtin") return;
  const now = new Date().toISOString();
  const next: Ability = {
    ...ability,
    stats: withRunStats(ability.stats ?? { runs: 0, failures: 0 }, ok, notes, now, differ),
    updatedAt: now,
  };
  await saveAbility(next, { check: false });
}
function validAbilityName(name: string): string {
  if (!NAME.test(name.trim())) throw new Error(`INVALID_ABILITY_NAME: ${name}`);
  return name.trim();
}

function validateAbility(ability: Ability): void {
  if (!ability.ways.length) throw new Error(`ABILITY_NO_WAYS: ${ability.name}`);
  for (const way of ability.ways) {
    if (!["api", "steps", "script", "page"].includes(way.kind))
      throw new Error(`ABILITY_BAD_WAY: ${ability.name}`);
    if (way.kind === "script" && (!way.code || !["node", "page"].includes(way.runtime)))
      throw new Error(`ABILITY_BAD_SCRIPT: ${ability.name}`);
  }
}

/** Offline deterministic schema validation for a stored ability. Returns a list of error strings. */
export function validateAbilitySchema(ability: Ability): string[] {
  const errors: string[] = [];
  if (!ability || typeof ability !== "object") return ["ability must be an object"];
  if (typeof ability.name !== "string" || !NAME.test(ability.name.trim()))
    errors.push(`invalid name: ${JSON.stringify(ability.name)}`);
  if (typeof ability.site !== "string" || !ability.site.trim()) errors.push("missing site");
  if (ability.kind !== "read" && ability.kind !== "write")
    errors.push(`invalid kind: ${JSON.stringify(ability.kind)}`);
  if (!Array.isArray(ability.ways) || !ability.ways.length) {
    errors.push("ways must be a non-empty array");
  } else {
    for (const [index, way] of ability.ways.entries()) {
      if (!way || typeof way !== "object") {
        errors.push(`way[${index}] must be an object`);
        continue;
      }
      if (!["api", "steps", "script", "page"].includes(way.kind)) {
        errors.push(`way[${index}] has invalid kind ${JSON.stringify(way.kind)}`);
      } else if (way.kind === "script") {
        if (!way.code || typeof way.code !== "string")
          errors.push(`way[${index}] script missing code`);
        if (way.runtime !== "node" && way.runtime !== "page")
          errors.push(`way[${index}] script has invalid runtime ${JSON.stringify(way.runtime)}`);
      }
    }
  }
  if (!ability.inputs || typeof ability.inputs !== "object" || Array.isArray(ability.inputs)) {
    errors.push("inputs must be an object");
  } else {
    const props = ability.inputs.properties;
    const req = ability.inputs.required;
    if (props !== undefined && (!props || typeof props !== "object" || Array.isArray(props))) {
      errors.push("inputs.properties must be an object");
    }
    if (req !== undefined) {
      if (!Array.isArray(req) || !req.every((item) => typeof item === "string")) {
        errors.push("inputs.required must be an array of strings");
      } else if (props && typeof props === "object" && !Array.isArray(props)) {
        for (const key of req) {
          if (!(key in props))
            errors.push(`inputs.required entry "${key}" missing from properties`);
        }
      }
    }
  }
  if (
    ability.outputs !== undefined &&
    (!ability.outputs || typeof ability.outputs !== "object" || Array.isArray(ability.outputs))
  ) {
    errors.push("outputs must be an object");
  }
  return errors;
}

export interface AbilityCheckReport {
  site: string;
  checked: number;
  invalid: { name: string; errors: string[] }[];
  shadows: BuiltinShadowInfo[];
}

async function listStoredAbilities(site: string): Promise<Ability[]> {
  const folder = abilityDirectory(site);
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) =>
    file.endsWith(".json"),
  );
  return (await Promise.all(files.map((file) => readAbilityFile(join(folder, file))))).filter(
    (ability): ability is Ability => !!ability,
  );
}

/**
 * Offline schema validation and built-in override shadow report for one site (or all sites
 * with built-in abilities when `site` is omitted).
 */
export async function checkSiteAbilities(site?: string): Promise<AbilityCheckReport[]> {
  const targets = site ? [siteName(site)] : builtinSites();
  const reports: AbilityCheckReport[] = [];
  for (const target of targets) {
    const stored = await listStoredAbilities(target);
    const invalid: { name: string; errors: string[] }[] = [];
    for (const ability of stored) {
      const errors = validateAbilitySchema(ability);
      if (errors.length) invalid.push({ name: ability.name, errors });
    }
    const shadows = detectBuiltinShadows(target, stored);
    reports.push({ site: target, checked: stored.length, invalid, shadows });
  }
  return reports;
}

/**
 * Restores a built-in ability by moving any stored override of the same name to trash/.
 */
export async function resetBuiltinOverride(
  site: string,
  name: string,
): Promise<{
  reset: boolean;
  site: string;
  name: string;
  isBuiltin: boolean;
  hadOverride: boolean;
}> {
  const key = siteName(site);
  if (!hasBuiltinAbility(key, name)) {
    return { reset: false, site: key, name, isBuiltin: false, hadOverride: false };
  }
  const direct = await readAbilityFile(join(abilityDirectory(key), abilitySlug(name) + ".json"));
  if (!direct) {
    return { reset: false, site: key, name, isBuiltin: true, hadOverride: false };
  }
  await trashAbility(key, name, "reset-builtin");
  return { reset: true, site: key, name, isBuiltin: true, hadOverride: true };
}
