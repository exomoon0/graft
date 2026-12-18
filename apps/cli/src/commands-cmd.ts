import { flag, has, type Args } from "browserkit/dist/args.js";
import { out } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { GROUP_ORDER } from "./usage-format.js";

// `graft commands`: the full catalog, including hidden utilities and aliases, searchable by name,
// group, summary and help text. `graft help --all` prints the same catalog as grouped usage.

function groupIndex(group: string): number {
  const index = (GROUP_ORDER as readonly string[]).indexOf(group);
  return index < 0 ? GROUP_ORDER.length : index;
}

function sorted(commands: readonly Command[]): Command[] {
  return [...commands].sort(
    (left, right) =>
      groupIndex(left.group) - groupIndex(right.group) || left.name.localeCompare(right.name),
  );
}

async function search(args: Args, getCommands: () => Command[]): Promise<number> {
  const commands = getCommands();
  const query = (flag(args, "find") ?? args.positional.join(" ")).trim().toLowerCase();
  if (has(args, "json")) {
    const rows = (
      query ? commands.filter((item) => searchable(item).includes(query)) : sorted(commands)
    ).map((command) => ({
      name: command.name,
      group: command.group,
      summary: command.summary,
      hidden: command.hidden === true,
    }));
    out(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (!query) {
    for (const command of sorted(commands))
      out(`${command.name.padEnd(18)} ${command.group.padEnd(14)} ${command.summary}`);
    return 0;
  }
  const matches = sorted(commands.filter((item) => searchable(item).includes(query)));
  if (!matches.length)
    out(`No command mentions ${JSON.stringify(query)}; graft commands lists them all.`);
  else
    for (const command of matches)
      out(`${command.name.padEnd(18)} ${command.group.padEnd(14)} ${command.summary}`);
  return 0;
}

function searchable(command: Command): string {
  return `${command.name} ${command.group} ${command.summary} ${command.help}`.toLowerCase();
}

export function commandsCatalogCommand(getCommands: () => Command[]): Command {
  return {
    name: "commands",
    group: "Explore",
    summary: "every command with its group and summary; search by what it does",
    help: `Usage: graft commands [query] [--find <topic>] [--json]

Lists every Graft command, including hidden utilities and aliases, with its group and summary.
A query searches names, summaries and help text. \`graft help --all\` prints the full catalog as
grouped usage.`,
    run: (args) => search(args, getCommands),
  };
}
