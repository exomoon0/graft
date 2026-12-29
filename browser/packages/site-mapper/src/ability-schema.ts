import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ability } from "./abilities.js";
import { abilityDirectory, abilitySlug } from "./ability-files.js";
import {
  builtinSites,
  detectBuiltinShadows,
  hasBuiltinAbility,
  type BuiltinShadowInfo,
} from "./builtin-abilities.js";
import { siteName } from "./registry.js";

const NAME = /^[a-z0-9][a-z0-9 _.-]{0,80}$/i;
const WAY_KINDS = new Set(["api", "steps", "script", "page"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateWay(way: unknown, index: number): string[] {
  if (!isPlainObject(way)) return [`way[${index}] must be an object`];
  const kind = way.kind;
  if (typeof kind !== "string" || !WAY_KINDS.has(kind)) {
    return [`way[${index}] has invalid kind ${JSON.stringify(kind)}`];
  }
  if (kind !== "script") return [];
  const errors: string[] = [];
  if (!way.code || typeof way.code !== "string") errors.push(`way[${index}] script missing code`);
  if (way.runtime !== "node" && way.runtime !== "page") {
    errors.push(`way[${index}] script has invalid runtime ${JSON.stringify(way.runtime)}`);
  }
  return errors;
}

function validateInputs(inputs: unknown): string[] {
  if (!isPlainObject(inputs)) return ["inputs must be an object"];
  const errors: string[] = [];
  const props = inputs.properties;
  const req = inputs.required;
  if (props !== undefined && !isPlainObject(props)) {
    errors.push("inputs.properties must be an object");
  }
  if (req === undefined) return errors;
  if (!Array.isArray(req) || !req.every((item) => typeof item === "string")) {
    errors.push("inputs.required must be an array of strings");
    return errors;
  }
  if (isPlainObject(props)) {
    for (const key of req) {
      if (!(key in props)) errors.push(`inputs.required entry "${key}" missing from properties`);
    }
  }
  return errors;
}

function validateWays(ways: unknown): string[] {
  if (!Array.isArray(ways) || !ways.length) return ["ways must be a non-empty array"];
  const errors: string[] = [];
  for (const [index, way] of ways.entries()) errors.push(...validateWay(way, index));
  return errors;
}

function validateHeader(ability: Ability): string[] {
  const errors: string[] = [];
  if (typeof ability.name !== "string" || !NAME.test(ability.name.trim())) {
    errors.push(`invalid name: ${JSON.stringify(ability.name)}`);
  }
  if (typeof ability.site !== "string" || !ability.site.trim()) errors.push("missing site");
  if (ability.kind !== "read" && ability.kind !== "write") {
    errors.push(`invalid kind: ${JSON.stringify(ability.kind)}`);
  }
  return errors;
}

/** Offline deterministic schema validation for a stored ability. Returns a list of error strings. */
export function validateAbilitySchema(ability: Ability): string[] {
  if (!ability || typeof ability !== "object") return ["ability must be an object"];
  const errors = [
    ...validateHeader(ability),
    ...validateWays(ability.ways),
    ...validateInputs(ability.inputs),
  ];
  if (ability.outputs !== undefined && !isPlainObject(ability.outputs)) {
    errors.push("outputs must be an object");
  }
  return errors;
}

/** Warning message when a saved non-builtin ability shadows a built-in one. */
export function builtinShadowWarning(
  saved: Pick<Ability, "createdBy" | "name">,
  site: string,
): string | undefined {
  if (saved.createdBy === "builtin" || !hasBuiltinAbility(site, saved.name)) return undefined;
  return `override warning: stored ability "${saved.name}" shadows built-in ${site}/${saved.name}; run "graft abilities reset ${site} ${saved.name} --builtin" to restore the built-in`;
}

export function validAbilityName(name: string): string {
  if (!NAME.test(name.trim())) throw new Error(`INVALID_ABILITY_NAME: ${name}`);
  return name.trim();
}

export function validateAbility(ability: Ability): void {
  if (!ability.ways.length) throw new Error(`ABILITY_NO_WAYS: ${ability.name}`);
  for (const way of ability.ways) {
    if (!["api", "steps", "script", "page"].includes(way.kind))
      throw new Error(`ABILITY_BAD_WAY: ${ability.name}`);
    if (way.kind === "script" && (!way.code || !["node", "page"].includes(way.runtime)))
      throw new Error(`ABILITY_BAD_SCRIPT: ${ability.name}`);
  }
}

export interface AbilityCheckReport {
  site: string;
  checked: number;
  invalid: { name: string; errors: string[] }[];
  shadows: BuiltinShadowInfo[];
}

export async function readStoredFile(path: string): Promise<Ability | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Ability;
    if (!value || typeof value.name !== "string" || !Array.isArray(value.ways)) return undefined;
    return {
      ...value,
      options: value.options ?? {},
      inputs: value.inputs ?? { type: "object", properties: {} },
    };
  } catch {
    return undefined;
  }
}

async function listStoredAbilities(site: string): Promise<Ability[]> {
  const folder = abilityDirectory(site);
  const files = (await readdir(folder).catch(() => [] as string[])).filter((file) =>
    file.endsWith(".json"),
  );
  return (await Promise.all(files.map((file) => readStoredFile(join(folder, file))))).filter(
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
export async function resetBuiltinOverrideWith(
  site: string,
  name: string,
  trash: (site: string, name: string, reason: string) => Promise<boolean>,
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
  const direct = await readStoredFile(join(abilityDirectory(key), abilitySlug(name) + ".json"));
  if (!direct) {
    return { reset: false, site: key, name, isBuiltin: true, hadOverride: false };
  }
  await trash(key, name, "reset-builtin");
  return { reset: true, site: key, name, isBuiltin: true, hadOverride: true };
}
