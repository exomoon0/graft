// Argument parsing for the browserkit command line: positional words, `--flag`, `--flag value`
// and `--key=value`. Flags that never take a value are listed here so that
// `browserkit crawl --json https://example.com` does not swallow the URL.

export interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

const BOOLEAN = new Set([
  "all",
  "actions",
  "all",
  "dry-run",
  "evidence",
  "explore",
  "feed",
  "first-wins",
  "help",
  "include-actions",
  "hidden",
  "http-only",
  "json",
  "media",
  "memory",
  "no-build",
  "no-boosts",
  "no-color",
  "no-gate",
  "no-register",
  "no-agents",
  "no-wait",
  "no-mouse",
  "no-open",
  "oauth",
  "pick",
  "uninstall-agents",
  "off",
  "play",
  "quiet",
  "quiet-bar",
  "raw",
  "reload",
  "undo-flags",
  "again",
  "ready",
  "repair",
  "screenshot",
  "no-screenshot",
  "no-diff",
  "full",
  "secrets",
  "typed",
  "steer",
  "wait",
  "yes",
  "secure",
  "site",
  "static",
  "summary",
  "dynamic",
  "status",
  "unreviewed",
  "values",
  "verbose",
  "webhook-only",
  "window",
  "zoom",
  "sound",
  "assemble",
  "background",
  "tunnel",
  "funnel",
  "teardown",
]);

export function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    // Only the first "=" separates name from value; later ones belong to the value
    // (a PAC URL query, a JSON-ish param), so split there rather than by count.
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = argv[index + 1];
    let value: string | undefined;
    if (inline !== undefined) value = inline;
    else if (!BOOLEAN.has(name) && next !== undefined && !next.startsWith("--")) {
      value = next;
      index++;
    }
    if (name === "domain" && value !== undefined && typeof flags.domain === "string")
      flags.domain = `${flags.domain},${value}`;
    else flags[name] = value ?? true;
    if (name === "param") {
      const [key, value] = String(flags.param).split("=", 2);
      flags[`param.${key ?? ""}`] = value ?? "";
    }
  }
  return { positional, flags };
}

/** The value of a flag, or undefined when it was left out or given without one. */
export function flag(args: Args, name: string): string | undefined {
  return typeof args.flags[name] === "string" ? (args.flags[name] as string) : undefined;
}

export function has(args: Args, name: string): boolean {
  return args.flags[name] !== undefined;
}

/** A flag that holds a comma-separated list. */
export function list(args: Args, name: string): string[] {
  const value = flag(args, name);
  return value
    ? value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

/** A positional or flag value as JSON; a bare word is a JSON string, not an error. */
export function jsonValue(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Call parameters: a JSON object, then `--param name=value` pairs on top. */
export function callParams(args: Args, json?: string): Record<string, unknown> {
  const parsed = jsonValue(json);
  const params: Record<string, unknown> =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(args.flags))
    if (key.startsWith("param.")) params[key.slice(6)] = value;
  return params;
}
