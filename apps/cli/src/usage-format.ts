import type { Command } from "browserkit/dist/usage.js";

// Graft's main help is a short, grouped launch surface: Get started / Control / Program /
// Automate / Connect / Explore. `graft commands` and `graft help --all` print the full catalog.

export const GROUP_ORDER = [
  "Get started",
  "Control",
  "Program",
  "Automate",
  "Connect",
  "Explore",
] as const;

function orderedGroups(groups: string[]): string[] {
  const known = GROUP_ORDER.filter((group) => groups.includes(group));
  const rest = groups.filter((group) => !(GROUP_ORDER as readonly string[]).includes(group));
  return [...known, ...rest.sort()];
}

export function formatUsage(
  commands: readonly Command[],
  program = "graft",
  includeHidden = false,
): string {
  const list = commands.filter((command) => includeHidden || !command.hidden);
  const groups = orderedGroups([...new Set(list.map((command) => command.group))]);
  const lines = [
    `${program}: let agents use your real Chrome, and turn sites into APIs and data.`,
    "",
    `  ${program} <command> [arguments] [--flags]`,
    `  ${program} <command> --help`,
    "",
  ];
  const width = Math.max(2, ...list.map((command) => command.name.length)) + 2;
  for (const group of groups) {
    lines.push(group);
    for (const command of list
      .filter((item) => item.group === group)
      .sort((left, right) => left.name.localeCompare(right.name)))
      lines.push(`  ${command.name.padEnd(width)}${command.summary}`);
    lines.push("");
  }
  lines.push(`Global flags: --max-output <n> caps output characters with a truncation marker.`);
  lines.push(`Run \`${program} <command> --help\` for the arguments and flags of one command.`);
  if (!includeHidden)
    lines.push(`Run \`${program} commands\` or \`${program} help --all\` for every command.`);
  return lines.join("\n");
}
