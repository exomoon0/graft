// What an ability promises its callers, checked when it is saved: every declared input is used by
// some way (or says "By design:"), and a replacement never drops an input, changes an input's type
// or drops an output field callers rely on. Stored test cases catch the other dishonest ability,
// one whose output never changes whatever the input.

import type { Ability } from "./abilities.js";
import { untestedWays } from "./ability-digest.js";

export interface AbilityTest {
  inputs: Record<string, unknown>;
  /** Values the result must contain. */
  expect?: Record<string, unknown>;
  /** An example value was a secret and was not stored. */
  redacted?: true;
  /** Why this case was kept, e.g. "another region" or "an empty listing". */
  purpose?: string;
}

export interface AbilityTestReport {
  ok: boolean;
  cases: { inputs: Record<string, unknown>; ok: boolean; error?: string; missing?: string[] }[];
  /** Two or more cases with different inputs returned the same result. */
  constant: boolean;
  /** Every way already had a passing test at this exact content, so nothing ran. */
  skipped?: boolean;
  /** The ways that answered during this run, by way id. Only these were proven. */
  ways?: string[];
}

/** The workflow error for an input the ability does not declare, or undefined when every name is. */
export function unknownInputMessage(
  ability: Ability,
  inputs: Record<string, unknown>,
): string | undefined {
  const declared = Object.keys(properties(ability.inputs));
  const known = new Set(declared);
  for (const name of Object.keys(inputs)) {
    if (known.has(name)) continue;
    const list = declared.length ? declared.join(", ") : "none";
    const near = closestName(name, declared);
    const hint = near ? ` Did you mean "${near}"?` : "";
    return `ABILITY_INPUT: Unknown input "${name}". Declared: ${list}.${hint}`;
  }
  return undefined;
}

function closestName(name: string, declared: string[]): string | undefined {
  let best: string | undefined;
  let score = 3;
  for (const candidate of declared) {
    const distance = edits(name, candidate);
    if (distance > 0 && distance < score) {
      score = distance;
      best = candidate;
    }
  }
  return best;
}

function edits(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) stepEdits(left, right, row, i);
  return row[right.length] ?? left.length;
}

function stepEdits(left: string, right: string, row: number[], i: number): void {
  let previous = i - 1;
  row[0] = i;
  for (let j = 1; j <= right.length; j++) {
    const current = row[j] ?? 0;
    const cost = left[i - 1] === right[j - 1] ? 0 : 1;
    row[j] = Math.min((row[j - 1] ?? 0) + 1, current + 1, previous + cost);
    previous = current;
  }
}

function properties(schema: unknown): Record<string, Record<string, unknown>> {
  const value = schema as { properties?: Record<string, Record<string, unknown>> } | undefined;
  if (value?.properties && typeof value.properties === "object") return value.properties;
  // Old abilities sometimes keep inputs as a flat name → spec map.
  if (schema && typeof schema === "object" && !("type" in schema))
    return schema as Record<string, Record<string, unknown>>;
  return {};
}

/** Input names some way references; undefined when a way's source is not visible here. */
function referencedText(ability: Ability): string | undefined {
  if (ability.ways.some((way) => way.kind === "steps" && !way.steps && !way.workflow))
    return undefined;
  return JSON.stringify([ability.ways, ability.options.recordMapping ?? {}]);
}

function referenced(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `\\{\\{\\s*(inputs\\.)?${escaped}\\b|(inputs|args)\\s*(\\.\\s*${escaped}\\b|\\[\\s*\\\\?["']${escaped})|"from":"${escaped}"`,
  ).test(text);
}

/** Code that hands `inputs` on whole or destructures it uses every input. */
const WHOLE = /\b(inputs|args)\b(?!\s*(\.|\[))|\{\{\s*inputs\s*\}\}/;

/** Declared inputs no way uses. An input described with "By design:" is exempt. */
export function unusedInputs(ability: Ability): string[] {
  const text = referencedText(ability);
  if (text === undefined) return [];
  const code = ability.ways
    .map((way) => (way.kind === "script" ? way.code : JSON.stringify(way)))
    .join("\n");
  if (WHOLE.test(code)) return [];
  return Object.entries(properties(ability.inputs))
    .filter(([, spec]) => !String(spec?.description ?? "").includes("By design:"))
    .filter(([name]) => !referenced(text, name))
    .map(([name]) => name);
}

/** Ways a replacement would break existing callers. */
export function contractBreaks(previous: Ability, next: Ability): string[] {
  const breaks: string[] = [];
  const before = properties(previous.inputs);
  const after = properties(next.inputs);
  for (const [name, spec] of Object.entries(before)) {
    if (!after[name]) breaks.push(`input ${name} removed`);
    else if (spec.type && after[name].type && spec.type !== after[name].type)
      breaks.push(`input ${name} changed from ${String(spec.type)} to ${String(after[name].type)}`);
  }
  const outputsBefore = properties(previous.outputs);
  const outputsAfter = properties(next.outputs);
  if (Object.keys(outputsBefore).length)
    for (const name of Object.keys(outputsBefore))
      if (!outputsAfter[name]) breaks.push(`output ${name} removed`);
  if (previous.kind === "read" && next.kind === "write") breaks.push("read became a write");
  return breaks;
}

/** Notes for the saver, not errors: things that make an ability less useful to callers. */
export function contractWarnings(ability: Ability): string[] {
  const warnings: string[] = [];
  if (!Object.keys(properties(ability.outputs)).length)
    warnings.push("no outputs declared: callers cannot rely on any field");
  if (ability.kind === "read" && !ability.tests?.length)
    warnings.push("no test cases: a broken or constant read goes unnoticed");
  if (ability.tests?.length) {
    const untested = untestedWays(ability);
    if (untested.length)
      warnings.push(
        `${untested.length} way(s) have no passing test for their current content: run abilities test`,
      );
  }
  if (ability.kind === "write" && !ability.options.readBack)
    warnings.push("no readBack: a write cannot confirm it changed the site");
  return warnings;
}

/** Exact field containment: `expect` fields must appear with equal values in the result. */
function matchesValue(actual: unknown, wanted: unknown): boolean {
  if (Array.isArray(wanted)) {
    if (!Array.isArray(actual)) return false;
    return wanted.every((item) => actual.some((entry) => matchesValue(entry, item)));
  }
  if (wanted && typeof wanted === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    const record = actual as Record<string, unknown>;
    return Object.entries(wanted as Record<string, unknown>).every(
      ([key, value]) => Object.hasOwn(record, key) && matchesValue(record[key], value),
    );
  }
  return Object.is(actual, wanted) || actual === wanted;
}

function containsField(value: unknown, key: string, wanted: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => containsField(item, key, wanted));
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, key) && matchesValue(record[key], wanted)) return true;
  return Object.values(record).some((child) => containsField(child, key, wanted));
}

/** Fields from `expect` that the result does not contain with the expected value. */
export function missingExpectations(result: unknown, expect: Record<string, unknown>): string[] {
  return Object.entries(expect)
    .filter(([field, wanted]) => !containsField(result, field, wanted))
    .map(([field]) => field);
}

/** Runs the stored cases; a read whose different inputs give one identical answer is constant. */
/**
 * Inputs that differ only by case or surrounding space ("oak lamp" and "Oak lamp ") ask the same
 * question: their equal answers do not show that the result ignores its inputs.
 */
function inputKey(inputs: Record<string, unknown>): string {
  return JSON.stringify(inputs, (_key, value: unknown) =>
    typeof value === "string" ? value.trim().replace(/\s+/g, " ").toLowerCase() : value,
  );
}

export async function testAbilityCases(
  ability: Ability,
  run: (inputs: Record<string, unknown>) => Promise<unknown>,
): Promise<AbilityTestReport> {
  const cases: AbilityTestReport["cases"] = [];
  const answers = new Map<string, string>();
  for (const test of ability.tests ?? []) {
    try {
      const value = await run(test.inputs);
      const missing = missingExpectations(value, test.expect ?? {});
      answers.set(inputKey(test.inputs), JSON.stringify(value));
      cases.push({
        inputs: test.inputs,
        ok: !missing.length,
        ...(missing.length ? { missing } : {}),
      });
    } catch (error) {
      cases.push({
        inputs: test.inputs,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const constant =
    ability.kind === "read" && answers.size >= 2 && new Set(answers.values()).size === 1;
  return { ok: !constant && cases.every((item) => item.ok), cases, constant };
}
