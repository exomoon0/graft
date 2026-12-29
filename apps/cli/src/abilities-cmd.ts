// graft abilities keeps browserkit's abilities command and adds test --all, rename, forget,
// versions and restore.

import {
  checkSiteAbilities,
  forgetAbility,
  listAbilityVersions,
  renameAbility,
  resetBuiltinOverride,
  restoreAbility,
  testAllAbilities,
} from "@browserkit/site-mapper";
import { has, type Args } from "browserkit/dist/args.js";
import { printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";

export function abilitiesCommand(original: Command): Command {
  return {
    ...original,
    group: "Program",
    summary: "list, run, test, check, rename, version, restore, reset and forget saved abilities",
    help: `${original.help}

  test --all                 every saved ability's stored tests and saved HTTP/DOM captures, offline
  check [site]               offline schema validation and built-in override shadow report
  rename <site> <from> <to>  rename one
  forget <site> <name>       drop one
  versions <site> <name>     earlier saved content, newest first
  restore <site> <name> <at> make an earlier version live again (same contract checks)
  reset <site> <name>        clear a way's breaker backoff (failure counts and retry times)
  reset <site> <name> --builtin  remove a stored override so the built-in ability runs again`,
    run: (args) => dispatch(original, args),
  };
}

type Handler = (
  site: string | undefined,
  from: string | undefined,
  to: string | undefined,
  args: Args,
) => Promise<number | undefined>;

const VERBS: Record<string, Handler> = {
  check: async (site, _from, _to, args) => check(site, has(args, "json")),
  rename: async (site, from, to) => (site && from && to ? rename(site, from, to) : undefined),
  forget: async (site, from) => (site && from ? forget(site, from) : undefined),
  versions: async (site, from, _to, args) =>
    site && from ? versions(site, from, has(args, "json")) : undefined,
  restore: async (site, from, to, args) =>
    site && from && to ? restore(site, from, to, has(args, "breaking")) : undefined,
  reset: async (site, from, _to, args) =>
    site && from && has(args, "builtin") ? resetBuiltin(site, from) : undefined,
};

async function check(site: string | undefined, json: boolean): Promise<number> {
  const reports = await checkSiteAbilities(site);
  if (json) {
    printJson(reports);
    return reports.some((report) => report.invalid.length > 0) ? 1 : 0;
  }
  let invalidCount = 0;
  let shadowCount = 0;
  for (const report of reports) {
    for (const bad of report.invalid) {
      invalidCount += 1;
      process.stdout.write(`invalid ${report.site} ${bad.name}: ${bad.errors.join("; ")}\n`);
    }
    for (const shadow of report.shadows) {
      shadowCount += 1;
      process.stdout.write(
        `shadow ${shadow.site} ${shadow.name}: stored ability overrides built-in (run: graft abilities reset ${shadow.site} ${shadow.name} --builtin)\n`,
      );
    }
  }
  if (!invalidCount && !shadowCount) {
    process.stdout.write(
      `ok (${reports.reduce((sum, r) => sum + r.checked, 0)} abilities checked, 0 invalid, 0 shadows)\n`,
    );
  } else {
    process.stdout.write(
      `${reports.reduce((sum, r) => sum + r.checked, 0)} checked, ${invalidCount} invalid, ${shadowCount} shadows\n`,
    );
  }
  return invalidCount ? 1 : 0;
}

async function resetBuiltin(site: string, name: string): Promise<number> {
  const res = await resetBuiltinOverride(site, name);
  if (!res.isBuiltin) {
    process.stderr.write(`${res.site} ${res.name} is not a built-in ability\n`);
    return 1;
  }
  if (!res.hadOverride) {
    process.stdout.write(`${res.site} ${res.name} has no stored override; built-in is active\n`);
    return 0;
  }
  process.stdout.write(`reset ${res.site} ${res.name} to built-in (override moved to trash)\n`);
  return 0;
}

async function dispatch(original: Command, args: Args): Promise<number> {
  const [verb, site, from, to] = args.positional;
  if (verb === "test" && has(args, "all")) return testAll();
  const handler = verb ? VERBS[verb] : undefined;
  const result = handler ? await handler(site, from, to, args) : undefined;
  return result ?? original.run(args);
}

async function versions(site: string, name: string, json: boolean): Promise<number> {
  const rows = await listAbilityVersions(site, name);
  if (json) {
    printJson(rows);
    return 0;
  }
  if (!rows.length) {
    process.stdout.write(`${site} ${name} has no earlier versions.\n`);
    return 0;
  }
  for (const row of rows)
    process.stdout.write(
      `${row.at}\t${row.ways.join("+") || "-"}\t${row.bytes} bytes${
        row.updatedAt ? `\tsaved ${row.updatedAt}` : ""
      }\n`,
    );
  return 0;
}

async function restore(site: string, name: string, at: string, breaking: boolean): Promise<number> {
  const saved = await restoreAbility(site, name, at, breaking ? { breaking: true } : {});
  process.stdout.write(`restored ${saved.ability.site} ${saved.ability.name} from ${at}\n`);
  for (const warning of saved.warnings) process.stdout.write(`note: ${warning}\n`);
  return 0;
}

async function testAll(): Promise<number> {
  const rows = await testAllAbilities({ dry: true });
  const failed = rows.filter((row) => !row.ok);
  for (const row of rows)
    if (!row.skipped)
      process.stdout.write(
        `${row.ok ? "ok" : "fail"} ${row.site} ${row.name}${row.error ? ` ${row.error}` : ""}${offlineNote(row.offline)}\n`,
      );
  process.stdout.write(`${rows.length} abilities, ${failed.length} failed\n`);
  return failed.length ? 1 : 0;
}

function offlineNote(offline?: { passed: number; failed: number; notChecked: number }): string {
  if (!offline) return "";
  return ` (saved: ${offline.passed} passed, ${offline.failed} failed, ${offline.notChecked} not checked)`;
}

async function rename(site: string, from: string, to: string): Promise<number> {
  const ability = await renameAbility(site, from, to);
  process.stdout.write(`${ability.site} ${ability.name}\n`);
  return 0;
}

async function forget(site: string, name: string): Promise<number> {
  const removed = await forgetAbility(site, name);
  process.stdout.write(removed ? `forgot ${name}\n` : `no ability ${name}\n`);
  return removed ? 0 : 1;
}
