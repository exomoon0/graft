import { cliModel } from "../host.js";
import {
  abilityHostFor,
  buildAbility,
  listAbilityVersions,
  restoreAbility,
  listAbilities,
  listSites,
  registryRoot,
  readAbility,
  runAbility,
  siteName,
  testAbility,
  trashAbility,
  migrateAllAbilities,
  resetAbilityStats,
  type AbilityVia,
} from "@browserkit/tools/site-to-api";
import { flag, has, jsonValue, type Args } from "../args.js";
import { out, printJson } from "../output.js";
import type { Command } from "../usage.js";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { dataDirectory } from "../paths.js";

// One named thing a site can do: list, inspect, run, retire, or migrate the old stores once.
async function abilities(args: Args): Promise<number> {
  const action = args.positional[0] ?? "list";
  if (action === "migrate") return migrate(args);
  if (action === "list") return list(args);
  if (action === "show") return show(args);
  if (action === "run") return run(args);
  if (action === "test") return test(args);
  if (action === "build") return build(args);
  if (action === "delete") return remove(args);
  if (action === "versions") return versions(args);
  if (action === "restore") return restore(args);
  if (action === "reset") return reset(args);
  throw new Error(
    "Usage: browserkit abilities <list|show|run|test|build|delete|versions|restore|reset|migrate>",
  );
}

async function build(args: Args): Promise<number> {
  const site = args.positional[1];
  const task = args.positional.slice(2).join(" ");
  if (!site || !task)
    throw new Error('Usage: browserkit abilities build <site> "<task>" [--write] [--name <n>]');
  const model = await cliModel();
  const name = flag(args, "name");
  const result = await buildAbility(siteName(site), task, {
    ...(has(args, "write") ? { kind: "write" as const } : {}),
    ...(name ? { name } : {}),
    ...(model ? { model } : {}),
  });
  if (has(args, "json")) printJson(result);
  else if (result.blocked) out(`Not built (${result.blocked.reason}): ${result.blocked.why}`);
  else
    out(
      `Built ${result.saved} on ${result.site}` +
        (result.tests
          ? `, ${result.tests.cases.filter((item) => item.ok).length}/${result.tests.cases.length} tests pass`
          : "") +
        (result.warnings?.length
          ? `\n${result.warnings.map((warning) => `note: ${warning}`).join("\n")}`
          : ""),
    );
  return result.blocked ? 1 : 0;
}

async function test(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name) throw new Error("Usage: browserkit abilities test <site> <name>");
  const report = await testAbility(siteName(site), name, { host: abilityHostFor(siteName(site)) });
  if (has(args, "json")) printJson(report);
  else {
    for (const item of report.cases)
      out(
        `${item.ok ? "ok  " : "FAIL"} ${JSON.stringify(item.inputs)}${item.error ? ` ${item.error}` : ""}${item.missing ? ` missing ${item.missing.join(", ")}` : ""}`,
      );
    if (report.constant)
      out("FAIL every case returned the same answer: the output ignores its inputs");
    if (!report.cases.length) out("No test cases stored on this ability.");
  }
  return report.ok ? 0 : 1;
}

async function list(args: Args): Promise<number> {
  const site = args.positional[1];
  const rows = site
    ? (await listAbilities(siteName(site))).map((ability) => ({
        ...ability,
        site: siteName(site),
      }))
    : (
        await Promise.all(
          (await abilitySites()).map(async (item) =>
            (await listAbilities(item)).map((ability) => ({ ...ability, site: item })),
          ),
        )
      ).flat();
  if (has(args, "json")) {
    printJson(rows);
    return 0;
  }
  if (!rows.length) {
    out(site ? `${siteName(site)} has no abilities.` : "No abilities yet.");
    return 0;
  }
  printGroup(
    "lookups",
    rows.filter((ability) => ability.kind !== "write"),
  );
  printGroup(
    "changes",
    rows.filter((ability) => ability.kind === "write"),
  );
  return 0;
}

function printGroup(
  label: string,
  rows: {
    site: string;
    kind: string;
    ways: { kind: string }[];
    name: string;
    description?: string;
  }[],
): void {
  if (!rows.length) return;
  out(label);
  for (const ability of rows)
    out(
      `${ability.site}\t${ability.kind}\t${ability.ways.map((way) => way.kind).join("+")}\t${ability.name}\t${ability.description ?? ""}`,
    );
}

async function show(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name) throw new Error("Usage: browserkit abilities show <site> <name>");
  const ability = await readAbility(siteName(site), name);
  if (!ability) throw new Error(`No ability ${JSON.stringify(name)} on ${siteName(site)}`);
  if (has(args, "json")) printJson(ability);
  else {
    out(`${ability.name} (${ability.kind}) on ${ability.site}`);
    if (ability.description) out(ability.description);
    out(`ways: ${ability.ways.map((way) => way.kind).join(", ")}`);
    if (ability.writes?.length)
      out(
        `writes: ${ability.writes
          .map(
            (write) =>
              `${write.kind} ${write.method ? `${write.method} ${write.path}` : write.what}`,
          )
          .join(", ")}`,
      );
    out(
      `runs: ${ability.stats.runs}, failures: ${ability.stats.failures}${ability.stats.lastOkAt ? `, last ok: ${ability.stats.lastOkAt}` : ""}${ability.stats.stale ? `, stale: ${ability.stats.staleWhy ?? "ways disagreed"}` : ""}`,
    );
    printWayStats(ability.stats.ways);
  }
  return 0;
}

function printWayStats(
  ways:
    | Record<
        string,
        {
          runs: number;
          failures: number;
          p50Ms?: number;
          retryAt?: string;
          unverifiedWhy?: string;
        }
      >
    | undefined,
): void {
  for (const [id, stats] of Object.entries(ways ?? {})) {
    const latency = stats.p50Ms !== undefined ? `, p50 ${stats.p50Ms}ms` : "";
    const retry = stats.retryAt ? `, retry ${stats.retryAt}` : "";
    const unverified = stats.unverifiedWhy ? `, unverified: ${stats.unverifiedWhy}` : "";
    out(`way ${id}: runs ${stats.runs}, failures ${stats.failures}${latency}${retry}${unverified}`);
  }
}

async function run(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name)
    throw new Error("Usage: browserkit abilities run <site> <name> [--inputs <json>]");
  const raw = flag(args, "inputs") ?? flag(args, "params");
  const inputs = raw ? jsonValue(raw) : {};
  const via = flag(args, "via") as AbilityVia | undefined;
  const key = flag(args, "key");
  const limit = flag(args, "limit");
  const cursor = flag(args, "cursor");
  const answer = await runAbility(siteName(site), name, inputs as Record<string, unknown>, {
    ...(via ? { via } : {}),
    ...(key ? { key } : {}),
    ...(limit ? { limit: Number(limit) } : {}),
    ...(cursor ? { cursor } : {}),
    host: abilityHostFor(siteName(site)),
  });
  if (has(args, "json")) printJson(answer);
  else printJson(answer.result);
  return 0;
}

/** Every site with stored abilities, mapped or not. */
async function abilitySites(): Promise<string[]> {
  const root = join(registryRoot(), "sites");
  // A site folder is named for its host, with a port's colon written as "_".
  const names = (await readdir(root).catch(() => [] as string[])).map((name) =>
    name.replace(/_(\d+)$/, ":$1"),
  );
  const mapped = (await listSites()).map((item) => item.site);
  return [...new Set([...mapped, ...names])].sort();
}

async function versions(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name) throw new Error("Usage: browserkit abilities versions <site> <name>");
  const list = await listAbilityVersions(siteName(site), name);
  if (has(args, "json")) printJson(list);
  else if (!list.length) out(`${name} on ${siteName(site)} has no earlier versions.`);
  else
    for (const item of list)
      out(`${item.at}\t${item.kind}\t${item.ways.join("+")}\t${item.updatedAt ?? ""}`);
  return 0;
}

async function restore(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  const at = args.positional[3];
  if (!site || !name || !at)
    throw new Error("Usage: browserkit abilities restore <site> <name> <version> [--breaking]");
  const restored = await restoreAbility(siteName(site), name, at, {
    ...(has(args, "breaking") ? { breaking: true } : {}),
  });
  if (has(args, "json")) printJson(restored);
  else out(`Restored ${name} on ${siteName(site)} to version ${at}.`);
  return 0;
}

async function reset(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name) throw new Error("Usage: browserkit abilities reset <site> <name>");
  const resetAbility = await resetAbilityStats(siteName(site), name);
  if (!resetAbility) throw new Error(`No ability ${JSON.stringify(name)} on ${siteName(site)}`);
  if (has(args, "json")) printJson(resetAbility);
  else
    out(
      `Reset ${resetAbility.name} on ${resetAbility.site}: breaker cleared ` +
        `(runs ${resetAbility.stats.runs}, failures ${resetAbility.stats.failures})`,
    );
  return 0;
}

async function remove(args: Args): Promise<number> {
  const site = args.positional[1];
  const name = args.positional[2];
  if (!site || !name) throw new Error("Usage: browserkit abilities delete <site> <name>");
  const removed = await trashAbility(siteName(site), name, "cli");
  if (!removed) throw new Error(`No ability ${JSON.stringify(name)} on ${siteName(site)}`);
  out(`Moved ${name} to ${siteName(site)}'s trash.`);
  return 0;
}

async function migrate(args: Args): Promise<number> {
  const report = await migrateAllAbilities({
    dryRun: has(args, "dry-run"),
    skillsDirectory: join(dataDirectory(), "site-skills"),
  });
  if (has(args, "json")) {
    printJson(report);
    return 0;
  }
  out(
    `${report.dryRun ? "Would migrate" : "Migrated"} ${report.sites.length} site(s); ${Object.entries(
      report.totals,
    )
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ")}`,
  );
  for (const site of report.sites)
    out(
      `${site.site}: ${site.abilities.length} abilities${site.skipped ? " (already migrated)" : ""}${
        site.unmigrated.length ? `, ${site.unmigrated.length} unmigrated` : ""
      }`,
    );
  return 0;
}

export const abilitiesCommand: Command = {
  name: "abilities",
  group: "Use a site",
  summary: "the named things a site can do (`actions` is the same command)",
  help: `Usage: browserkit abilities <list|show|run|test|build|delete|versions|restore|reset|migrate> [site] [name]

  list [site] [--json]          abilities, with kind, ways and description
  show <site> <name> [--json]   full definition and run stats (a way's retry time is its breaker backoff)
  reset <site> <name> [--json]  clear a way's breaker backoff (failure counts and retry times)
  run <site> <name> [--inputs '<json>'] [--via api|steps|script|page] [--json]
      [--key <k>]                 writes: the same key never applies twice within a day
      [--limit <n>] [--cursor <c>]  lists: one page, with next_cursor and has_more
  test <site> <name> [--json]   run its stored test cases; fails on constant output
  build <site> "<task>" [--write] [--name <n>] [--json]
                                an agent does the task in a background tab (writes in dry
                                run) and saves a tested ability for it, or says why not
  delete <site> <name>          move it to trash/ instead of hard-deleting
  versions <site> <name> [--json]  earlier saved versions, newest first
  restore <site> <name> <version> [--breaking]  put an earlier version back
  migrate [--dry-run] [--json]  convert every old site store into abilities + notes

In code and the agent tools too (saveAbility, site_mapper ability_*). \`browserkit actions\` is
the same command, from when users called them actions. Old recipe/workflow/site-tools names
remain as hidden aliases for one release.`,
  run: abilities,
};

/** The name users had before abilities were called abilities everywhere. */
export const abilitiesAliasCommand: Command = {
  ...abilitiesCommand,
  name: "actions",
  hidden: true,
};
