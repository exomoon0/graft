import { readFile } from "node:fs/promises";
import { flag, has, type Args } from "browserkit/dist/args.js";
import { out } from "browserkit/dist/output.js";
import type { BrowserCell, CellOptions } from "./cell-run.js";

// `graft repl`: one cell of browser code in the user's Chrome. Any runner works: the full CLI's
// daemon host, or repl-fast.ts's lean one.

export interface CellRunner {
  runCell(code: string, options?: CellOptions): Promise<BrowserCell>;
  runInBrowser(code: string, options?: CellOptions): Promise<unknown>;
}

/** A cell with no --timeout still gets a bounded deadline (the daemon's own default is the same). */
export const DEFAULT_REPL_TIMEOUT_MS = 60_000;

// Lines Graft itself logs while a cell runs: tips, action receipts, warnings and host notes.
// --quiet drops these while keeping the code's own console.log lines on stdout.
const GRAFT_CHATTER =
  /^(?:\[(?:tip|ok|closed|warn|learned|observe|act|extract|wait|wall|site|batch|note)\]\s|closed_tabs:|Final observation unavailable:|Note: \d+ tabs? you opened were never used|Note: [\w$]+ (?:is|are) (?:a )?browser global|Note: \S+ has refused \d+ attempts|Hint: the saved ability no longer matches the site|Next: )/;

/** What `graft repl --quiet` prints: only the lines the cell's own code logged. */
export function replQuietText(cell: { output?: string }): string {
  const output = cell.output?.trimEnd();
  if (!output) return "";
  return output
    .split("\n")
    .filter((line) => !GRAFT_CHATTER.test(line))
    .join("\n")
    .trimEnd();
}

/** What `graft repl` prints: the cell's log, then its value. */
export function replText(cell: { output?: string; value?: unknown }): string {
  const output = cell.output?.trimEnd();
  // bu.state() logs its text and returns it; print it once.
  const echoed = typeof cell.value === "string" && Boolean(output?.includes(cell.value.trimEnd()));
  return [output, echoed ? "" : cellText(cell.value)].filter(Boolean).join("\n");
}

/** A timeout gets the recovery step named; other errors stay as the cell reported them. */
export function replErrorMessage(error: unknown, explicitTimeout: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!/timed?\s?out|timeout|deadline/i.test(message)) return message;
  const hint = explicitTimeout
    ? "pass a larger --timeout <seconds>, or split the work into smaller cells"
    : `cells default to ${DEFAULT_REPL_TIMEOUT_MS / 1000}s; pass --timeout <seconds> for longer work, or split it into smaller cells`;
  return `${message}\nHint: ${hint}.`;
}

function cellText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

async function replCode(args: Args): Promise<string> {
  const given = args.positional.join(" ");
  const code =
    given === "-"
      ? await readStdin()
      : given.startsWith("@")
        ? await readFile(given.slice(1), "utf8")
        : given;
  if (!code.trim())
    throw new Error(
      `Usage: graft repl "<code>" | @file.js | - [--session name] [--browser name] [--timeout s] [--quiet]

A cell times out after ${DEFAULT_REPL_TIMEOUT_MS / 1000} seconds unless --timeout sets another limit.
--quiet hides Graft's own tips and receipts; your console.log lines still print.`,
    );
  return code;
}

export async function repl(host: CellRunner, args: Args): Promise<number> {
  const code = await replCode(args);
  const session = flag(args, "session") ?? "cli";
  const browser = flag(args, "browser");
  const where = { session, ...(typeof browser === "string" ? { browser } : {}) };
  // Seconds, as the help says; 500ms and 2s also read as written. No --timeout still gets a
  // bounded default so a stalled page call can never hang a headless caller forever.
  const explicit = timeoutMs(flag(args, "timeout"));
  const timeout = explicit ?? DEFAULT_REPL_TIMEOUT_MS;
  const quiet = has(args, "quiet");
  try {
    const cell = await host.runCell(code, { ...where, timeoutMs: timeout });
    // What the cell logged comes first, then its value, as in the engine's own repl.
    if (quiet) {
      const logged = replQuietText(cell);
      if (logged) out(logged);
    } else out(replText(cell));
    return 0;
  } catch (error) {
    const logged = (error as { output?: string }).output?.trimEnd();
    if (logged) {
      const text = quiet ? replQuietText({ output: logged }) : logged;
      if (text) out(text);
    }
    // A timed-out cell can leave its tabs and jobs behind: close the session's own.
    if (/timed?\s?out|timeout|deadline/i.test(String(error)))
      await host
        .runInBrowser("await browser.session.close()", { ...where, timeoutMs: 5000 })
        .catch(() => undefined);
    // --quiet drops Graft's output, never the error: it goes to stderr.
    process.stderr.write(replErrorMessage(error, explicit !== undefined) + "\n");
    return 1;
  }
}

function timeoutMs(value: string | true | undefined): number | undefined {
  if (value === undefined || value === true) return undefined;
  const text = String(value).trim();
  const seconds = /^(\d+(?:\.\d+)?)s$/i.exec(text);
  const millis = /^(\d+)ms$/i.exec(text);
  const number = seconds
    ? Number(seconds[1]) * 1000
    : millis
      ? Number(millis[1])
      : Number(text) * 1000;
  return Number.isFinite(number) && number > 0 ? Math.round(number) : undefined;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
