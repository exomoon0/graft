// `graft abilities test --all`. Dry mode checks stored cases without calling a site, so unit
// tests and a machine with no browser can still run it.

import { readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { listAbilities, type Ability, type AbilityHost } from "./abilities.js";
import { unusedInputs, testAbilityCases } from "./ability-contract.js";
import { untestedWays } from "./ability-digest.js";
import { siteDir } from "./registry.js";
import { readSavedCaptures, testSavedCaptures } from "./ability-saved-test.js";

export interface AbilityTestRow {
  site: string;
  name: string;
  ok: boolean;
  skipped?: boolean;
  error?: string;
  /** Offline checks from saved HTTP and DOM captures (ability-saved-test.ts), when there are any. */
  offline?: { passed: number; failed: number; notChecked: number };
}

export async function testAllAbilities(
  options: { dry?: boolean; host?: AbilityHost; sites?: string[] } = {},
): Promise<AbilityTestRow[]> {
  const sites = options.sites ?? (await readdir(dirname(siteDir("x"))).catch(() => [] as string[]));
  const rows: AbilityTestRow[] = [];
  for (const site of sites) {
    for (const ability of await listAbilities(site))
      rows.push(await oneAbility(ability, options.dry !== false, options.host));
  }
  return rows;
}

async function oneAbility(
  ability: Ability,
  dry: boolean,
  host: AbilityHost | undefined,
): Promise<AbilityTestRow> {
  if (ability.kind === "write" || ability.createdBy === "builtin")
    return { site: ability.site, name: ability.name, ok: true, skipped: true };
  const row = dry || !host ? await dryCheck(ability) : await liveCheck(ability, host);
  return withSavedCaptures(ability, row);
}

/** Saved captures run offline beside the stored tests; a failed one fails the row. */
async function withSavedCaptures(ability: Ability, row: AbilityTestRow): Promise<AbilityTestRow> {
  const captures = await readSavedCaptures(ability.site, ability.name);
  if (!captures) return row;
  const results = await testSavedCaptures(ability, captures);
  const count = (status: string) => results.filter((item) => item.status === status).length;
  const offline = {
    passed: count("passed"),
    failed: count("failed"),
    notChecked: count("not_checked"),
  };
  const failed = results.find((item) => item.status === "failed");
  if (!failed) return { ...row, skipped: row.skipped && !offline.passed, offline };
  const error = `offline ${failed.name}: ${failed.reason ?? "failed"}`;
  return {
    ...row,
    ok: false,
    skipped: false,
    error: row.error ? `${row.error}; ${error}` : error,
    offline,
  };
}

async function dryCheck(ability: Ability): Promise<AbilityTestRow> {
  const unused = ability.createdBy === "agent" ? unusedInputs(ability) : [];
  if (unused.length)
    return {
      site: ability.site,
      name: ability.name,
      ok: false,
      error: `unused ${unused.join(", ")}`,
    };
  if (!ability.tests?.length)
    return { site: ability.site, name: ability.name, ok: true, skipped: true };
  const report = await testAbilityCases(ability, async (inputs) => {
    const test = ability.tests?.find(
      (item) => JSON.stringify(item.inputs) === JSON.stringify(inputs),
    );
    return test?.expect ?? { inputs };
  });
  const error = report.constant ? "constant" : report.ok ? undefined : "failed";
  return { site: ability.site, name: ability.name, ok: report.ok, ...(error ? { error } : {}) };
}

async function liveCheck(ability: Ability, host: AbilityHost): Promise<AbilityTestRow> {
  // A passing live test is cached against the way's normalized code digest, so comments and
  // whitespace do not spend another live call while a semantic edit does.
  if (ability.tests?.length && untestedWays(ability).length === 0)
    return { site: ability.site, name: ability.name, ok: true, skipped: true };
  const report = await testAbilityCases(ability, async (inputs) => {
    const { runAbility } = await import("./abilities.js");
    return (await runAbility(ability.site, ability.name, inputs, { host })).result;
  });
  return {
    site: ability.site,
    name: ability.name,
    ok: report.ok,
    ...(report.ok ? {} : { error: report.constant ? "constant" : "failed" }),
  };
}
