// Runs one way of an ability against a host: an API call or chain, a workflow, a page collect,
// or a script. The runner decides the order and what a failure means; this file only attempts.

import { runNodeScript } from "./ability-node.js";
import { wrapPageScriptCode } from "./ability-script-wrap.js";
import { refuseUnsettled, type AbilityStepCursor } from "./ability-writes.js";
import { closestControls, resolveControlDetailed, type FallbackTarget } from "./step-fallbacks.js";
import type {
  Ability,
  AbilityApiStep,
  AbilityHost,
  AbilityWay,
  AbilityWayApi,
  AbilityWayPage,
  AbilityWayScript,
  AbilityWaySteps,
} from "./abilities.js";
export { defaultHost, readOnlyHost } from "./ability-host.js";
import { handleCall } from "./ability-host.js";

export interface AbilityWriteProgress {
  reachedCommit: boolean;
  returnedEffects: number;
  checkpoint: (cursor: AbilityStepCursor) => Promise<void>;
}

async function runStep(
  progress: AbilityWriteProgress | undefined,
  id: string,
  mayMutate: boolean,
  run: () => Promise<unknown>,
): Promise<unknown> {
  if (progress) {
    await progress.checkpoint({ id, phase: "entered", returnedEffects: progress.returnedEffects });
    if (mayMutate) progress.reachedCommit = true;
  }
  const result = await run();
  refuseUnsettled(result, progress?.reachedCommit === true);
  if (progress) {
    if (mayMutate) progress.returnedEffects++;
    await progress.checkpoint({ id, phase: "returned", returnedEffects: progress.returnedEffects });
  }
  return result;
}

export async function attemptWay(
  ability: Ability,
  way: AbilityWay,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress?: AbilityWriteProgress,
): Promise<unknown> {
  if (way.kind === "api") return attemptApi(way, inputs, host, progress);
  if (way.kind === "steps") return attemptSteps(way, inputs, host, progress);
  if (way.kind === "page")
    return runStep(progress, "page:0", true, () => attemptPage(way, inputs, host));
  return attemptScript(ability, way, inputs, host, progress);
}

async function attemptApi(
  way: AbilityWayApi,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress?: AbilityWriteProgress,
): Promise<unknown> {
  const operations = apiOperations(way);
  if (!operations.length) throw new Error("API way has no operation");
  const call = host.write ?? host.call;
  if (!call) throw new Error("ABILITY_NEEDS: no site API transport");
  if (way.open) await openForApi(way, inputs, host);
  const stepResults: unknown[] = [];
  let result: unknown;
  for (const [index, step] of operations.entries()) {
    // A chain may perform several writes, including before its nominal commit point.
    result = await runStep(progress, "api:" + index, step.settings !== true, () =>
      callApiStep(step, way, inputs, stepResults, call, host),
    );
  }
  return result;
}

function apiOperations(way: AbilityWayApi): AbilityApiStep[] {
  if (way.operations) return way.operations;
  return way.operation ? [{ operation: way.operation }] : [];
}

async function openForApi(
  way: AbilityWayApi,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<void> {
  if (!way.open) return;
  if (!host.open) throw new Error("ABILITY_NEEDS: this host cannot open a page for that way");
  await host.open(String(fill(way.open, inputs)));
}

async function callApiStep(
  step: AbilityApiStep,
  way: AbilityWayApi,
  inputs: Record<string, unknown>,
  stepResults: unknown[],
  call: (operation: string, params: Record<string, unknown>) => Promise<unknown>,
  host: AbilityHost,
): Promise<unknown> {
  const params = fill(
    { ...(way.params ?? {}), ...(step.params ?? {}) },
    inputs,
    stepResults,
  ) as Record<string, unknown>;
  const result = await call(host.resolveOperation?.(step.operation) ?? step.operation, params);
  stepResults.push(result);
  return result;
}

async function attemptSteps(
  way: AbilityWaySteps,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress?: AbilityWriteProgress,
): Promise<unknown> {
  if (host.act && host.controls && savedSteps(way).length)
    return replaySaved(way, inputs, host, progress);
  const workflow = host.workflow;
  if (!workflow) throw new Error("No workflow runtime is attached");
  // The host does not expose its internal boundaries. Fence the whole invocation.
  return runStep(progress, "workflow:0", true, () =>
    workflow({
      ...(way.name ? { name: way.name } : {}),
      ...(way.workflow ? { workflow: way.workflow } : {}),
      inputs: { ...inputs, ...(fill(way.params ?? {}, inputs) as Record<string, unknown>) },
    }),
  );
}

interface SavedStep {
  kind: string;
  target?: FallbackTarget;
  args?: string[];
  onPageType?: string;
  write?: boolean;
  expectRequest?: { method?: string };
  /** Click only changes a choice that spends nothing until a later step commits. */
  settings?: true;
}

function savedSteps(way: AbilityWaySteps): SavedStep[] {
  if (!Array.isArray(way.steps)) return [];
  return way.steps.filter(isSavedStep);
}

function isSavedStep(value: unknown): value is SavedStep {
  return Boolean(
    value && typeof value === "object" && typeof (value as { kind?: unknown }).kind === "string",
  );
}

async function replaySaved(
  way: AbilityWaySteps,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress?: AbilityWriteProgress,
): Promise<unknown> {
  const act = host.act;
  if (!act || !host.controls) throw new Error("ABILITY_NEEDS: no step replay is attached");
  const steps = savedSteps(way);
  const commit = Math.min(way.commit ?? steps.length - 1, Math.max(steps.length - 1, 0));
  let last: unknown;
  for (const [index, step] of steps.entries()) {
    const target = await currentTarget(
      step,
      fillTarget(step.target, inputs),
      host,
      isWriteStep(step, index, commit),
    );
    last = await runStep(progress, "steps:" + index, mayMutateStep(step, index, commit), () =>
      act({
        kind: step.kind,
        ...(target ? { target } : {}),
        args: fillArgs(step.args, inputs),
      }),
    );
  }
  return last;
}

/** Preparatory form/input steps can retry before commit unless a saved effect says otherwise. */
function mayMutateStep(step: SavedStep, index: number, commit: number): boolean {
  const method = step.expectRequest?.method?.toUpperCase();
  if (step.write === true || (method && !["GET", "HEAD", "OPTIONS"].includes(method))) return true;
  if (step.settings === true) return false;
  if (isWriteStep(step, index, commit)) return true;
  return !/^(?:fill|type|read|wait|open|navigate)$/i.test(step.kind);
}

/**
 * A saved step is a write when it is at or after the way's commit point and spends something
 * (not a mere setting): from there on, a guessed target would act on the wrong control.
 * Settings steps and reads keep the older drift answer.
 */
function isWriteStep(step: SavedStep, index: number, commit: number): boolean {
  return index >= commit && step.settings !== true;
}

/**
 * The control a saved step acts on now: the saved one, or one renamed control (reported as
 * adapted). A write step whose best match is several controls is refused with a structured
 * `AMBIGUOUS_WRITE_TARGET` error naming the candidates — never guessed.
 */
async function currentTarget(
  step: SavedStep,
  target: FallbackTarget | undefined,
  host: AbilityHost,
  write = false,
): Promise<FallbackTarget | undefined> {
  const page = step.onPageType && host.pageType ? await host.pageType() : undefined;
  if (step.onPageType && page && page !== step.onPageType)
    throw new Error(`ABILITY_DRIFT: page type ${page} is not ${step.onPageType}`);
  if (!target || !host.controls) return target;
  return resolvedTarget(step, target, await host.controls(), host, write);
}

function resolvedTarget(
  step: SavedStep,
  target: FallbackTarget,
  controls: Awaited<ReturnType<NonNullable<AbilityHost["controls"]>>>,
  host: AbilityHost,
  write: boolean,
): FallbackTarget {
  const resolved = resolveControlDetailed(target, controls);
  if (resolved?.ambiguous?.length) {
    if (write) throw new Error(ambiguousWriteMessage(step, target, resolved.ambiguous));
    throw new Error(driftMessage(target, closestControls(target, controls)));
  }
  const hit = resolved?.control;
  if (!hit) throw new Error(driftMessage(target, closestControls(target, controls)));
  if (hit.adapted) host.noteAdapted?.({ from: pick(target), to: pick(hit.control) });
  return { ...target, ...pick(hit.control) };
}

function ambiguousWriteMessage(
  step: SavedStep,
  target: FallbackTarget,
  candidates: readonly FallbackTarget[],
): string {
  const wanted = `${target.role ?? "control"} ${JSON.stringify(target.name ?? target.text ?? target.css ?? "")}`;
  const named = candidates
    .slice(0, 5)
    .map(
      (item) => `${item.role ?? "?"} ${JSON.stringify(item.name ?? item.text ?? item.css ?? "")}`,
    )
    .join(", ");
  return (
    `AMBIGUOUS_WRITE_TARGET: step ${JSON.stringify(step.kind)} wanted ${wanted} but ` +
    `${candidates.length} controls match it (${named}); refusing to guess which one a write ` +
    `should act on. Scope the saved step to one control (a narrower name or CSS path) and save again.`
  );
}

function pick(control: FallbackTarget): { role?: string; name?: string } {
  return {
    ...(control.role ? { role: control.role } : {}),
    ...(control.name ? { name: control.name } : {}),
  };
}

function driftMessage(target: FallbackTarget, closest: FallbackTarget[]): string {
  const wanted = `${target.role ?? "control"} ${JSON.stringify(target.name ?? target.text ?? target.css ?? "")}`;
  const near = closest.map((item) => `${item.role ?? "?"} ${JSON.stringify(item.name ?? "")}`);
  return `ABILITY_DRIFT: no ${wanted} on the page now${near.length ? `; closest: ${near.join(", ")}` : ""}`;
}

function fillTarget(
  target: FallbackTarget | undefined,
  inputs: Record<string, unknown>,
): FallbackTarget | undefined {
  if (!target) return undefined;
  return {
    ...target,
    ...(target.name ? { name: fillText(target.name, inputs) } : {}),
    ...(target.text ? { text: fillText(target.text, inputs) } : {}),
  };
}

function fillArgs(args: string[] | undefined, inputs: Record<string, unknown>): string[] {
  return (args ?? []).map((arg) => fillText(arg, inputs));
}

function fillText(text: string, inputs: Record<string, unknown>): string {
  return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(inputs, name) ? String(inputs[name]) : whole,
  );
}

async function attemptPage(
  way: AbilityWayPage,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<unknown> {
  if (!host.collect) throw new Error("No browser is attached for a page way");
  return host.collect({
    ...(way.collect ?? { row: "body", fields: {} }),
    ...(way.url ? { url: fill(way.url, inputs) as string } : {}),
  });
}

async function attemptScript(
  ability: Ability,
  way: AbilityWayScript,
  inputs: Record<string, unknown>,
  host: AbilityHost,
  progress?: AbilityWriteProgress,
): Promise<unknown> {
  if (way.runtime === "page") {
    if (!host.script) throw new Error("No browser is attached for a page script");
    try {
      return await runStep(progress, "page-script:0", true, () => runPageScript(way, inputs, host));
    } catch (error) {
      // A script that threw before it touched the page cannot have committed anything.
      if (progress && (error as { pageUntouched?: boolean }).pageUntouched)
        progress.reachedCommit = false;
      throw error;
    }
  }
  return runStep(progress, "node-script:0", true, () =>
    runNodeScript(
      way.code,
      inputs,
      host.call ?? (async (operation, params) => handleCall(ability.site, operation, params)),
      ability.site,
    ),
  );
}

async function runPageScript(
  way: AbilityWayScript,
  inputs: Record<string, unknown>,
  host: AbilityHost,
): Promise<unknown> {
  if (!host.script) throw new Error("No browser is attached for a page script");
  const code = wrapPageScriptCode(way.code);
  const extra = (way.input && typeof way.input === "object" ? way.input : {}) as Record<
    string,
    unknown
  >;
  // The script gets the inputs themselves (flat), over the way's own defaults.
  return host.script(code, { ...extra, ...inputs });
}

/** Fills `{{inputs.x}}` and `{{last.field}}` in a way's params. */
export function fill(
  value: unknown,
  inputs: Record<string, unknown>,
  steps: unknown[] = [],
): unknown {
  if (typeof value === "string") return fillString(value, inputs, steps);
  if (Array.isArray(value)) return value.map((item) => fill(item, inputs, steps));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fill(item, inputs, steps)]),
    );
  return value;
}

function fillString(value: string, inputs: Record<string, unknown>, steps: unknown[]): unknown {
  const whole = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(value);
  if (whole) return lookup(whole[1] ?? "", inputs, steps);
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, path: string) =>
    String(lookup(path, inputs, steps) ?? ""),
  );
}

function lookup(path: string, inputs: Record<string, unknown>, steps: unknown[]): unknown {
  const [head = "", ...rest] = path.split(".");
  let value = lookupHead(head, inputs, steps);
  for (const key of rest) value = (value as Record<string, unknown> | undefined)?.[key];
  return value;
}

function lookupHead(head: string, inputs: Record<string, unknown>, steps: unknown[]): unknown {
  if (head === "inputs") return inputs;
  if (head === "last") return steps[steps.length - 1];
  if (head === "steps") return steps;
  return undefined;
}
