import { readFileSync } from "node:fs";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { XrayExportFormat, XrayRecord } from "@graft/utilities";

// `graft xray`: read-only X-ray tools for JSON API responses already received. `check`
// validates a display-only rules file, `extract` reads a received JSON body and emits matching
// records, and `export` re-formats extracted records. Nothing is replayed or rewritten.

export const XRAY_HELP = `Usage: graft xray check <config.yaml> [--json]
       graft xray extract <config.yaml> --url <url> --body <file> [--format json|ndjson|csv]
       graft xray export <records.json> [--format json|ndjson|csv]

Read-only DevTools X-ray tools. Rules are display-only: config files with rewrite, removal,
blur or bypass options are refused. Selectors use dot/bracket paths (optional [n] and [*]).
Enrichment JSON files named beside the config add tags and extra fields by entity id.

  check    parse and validate a rules file, printing its rules and overlay settings
  extract  read an already-received JSON body (--body - reads stdin), match rules against
           --url, and print extracted records
  export   read records from a JSON array or {"records": [...]} and print them in --format

  --format <fmt>  json (default), ndjson, or csv
  --json          print check output as JSON (same as --format json for extract/export)`;

export interface XrayDeps {
  stdout(text: string): void;
  stderr(text: string): void;
}

const FORMATS = new Set<XrayExportFormat>(["json", "ndjson", "csv"]);

function formatOf(args: Args): XrayExportFormat {
  const raw = flag(args, "format");
  if (raw === undefined) return "json";
  if (!FORMATS.has(raw as XrayExportFormat)) {
    throw new Error("--format must be json, ndjson, or csv");
  }
  return raw as XrayExportFormat;
}

function readText(path: string): string {
  return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
}

function parseBody(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("--body must contain valid JSON");
  }
}

async function checkAction(configPath: string, args: Args, deps: XrayDeps): Promise<number> {
  const mod = await import("@graft/utilities");
  const loaded = mod.loadXrayConfig(configPath);
  if (has(args, "json")) {
    deps.stdout(`${JSON.stringify(loaded, null, 2)}\n`);
    return 0;
  }
  const { config } = loaded;
  deps.stdout(`config=${loaded.path} version=${config.version} rules=${config.rules.length}\n`);
  for (const rule of config.rules) {
    deps.stdout(
      `rule ${rule.id} enabled=${rule.enabled} match=${rule.match.join(",")} ` +
        `fields=${rule.fields.map((field) => field.path).join(",")}\n`,
    );
  }
  deps.stdout(
    `overlay title=${config.overlay.title} position=${config.overlay.position} ` +
      `maxRows=${config.overlay.maxRows} enabled=${config.overlay.enabled}\n`,
  );
  return 0;
}

async function extractAction(configPath: string, args: Args, deps: XrayDeps): Promise<number> {
  const url = flag(args, "url");
  const bodyPath = flag(args, "body");
  if (!url || !bodyPath) throw new Error(XRAY_HELP);
  const mod = await import("@graft/utilities");
  const loaded = mod.loadXrayConfig(configPath);
  const enrichment = mod.loadXrayConfigEnrichment(loaded.config);
  const body = parseBody(readText(bodyPath));
  const records: XrayRecord[] = [];
  for (const rule of loaded.config.rules) {
    if (!rule.enabled) continue;
    if (!rule.match.some((pattern) => mod.matchUrlPattern(pattern, url))) continue;
    records.push(
      ...mod.extractXrayRecords(
        {
          body,
          url,
          requestId: "cli",
          status: null,
          receivedAt: new Date().toISOString(),
          enrichment,
        },
        rule,
      ),
    );
  }
  deps.stdout(mod.exportXrayRecords(records, formatOf(args)));
  return 0;
}

function recordsFromFile(path: string): XrayRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error(`${path} must contain valid JSON`);
  }
  const candidate =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) && "records" in parsed
      ? (parsed as { records?: unknown }).records
      : parsed;
  if (!Array.isArray(candidate)) {
    throw new Error("records file must be a JSON array or an object with a records array");
  }
  for (const item of candidate) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("every exported record must be a JSON object");
    }
  }
  return candidate as XrayRecord[];
}

async function exportAction(recordsPath: string, args: Args, deps: XrayDeps): Promise<number> {
  const mod = await import("@graft/utilities");
  deps.stdout(mod.exportXrayRecords(recordsFromFile(recordsPath), formatOf(args)));
  return 0;
}

/** Runs one `graft xray` action. */
export async function runXray(
  args: Args,
  deps: XrayDeps = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const action = args.positional[0];
  const target = args.positional[1];
  if (!action || !target) throw new Error(XRAY_HELP);
  if (action === "check") return checkAction(target, args, deps);
  if (action === "extract") return extractAction(target, args, deps);
  if (action === "export") return exportAction(target, args, deps);
  throw new Error(XRAY_HELP);
}

export function xrayCommand(): Command {
  return {
    name: "xray",
    group: "Utilities",
    summary: "read-only DevTools X-ray inspector: validate rules, extract and export records",
    help: XRAY_HELP,
    run: (args) => runXray(args),
  };
}
