// Output for the command line: a line of text, a JSON document, or a table of rows.
// A closed pipe (`| head`, `| jq` — on macOS, Linux and Windows alike) ends the command
// quietly: EPIPE is ignored everywhere here, never a stack trace or a non-zero exit.
import {
  truncateOutput,
  withBoundaryJson,
  wrapContentBoundary,
  wrapDialogBoundary,
  wrapErrorBoundary,
  type BoundaryOptions,
} from "@browserkit/protocol";

function isEpipe(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EPIPE"
  );
}

let guardInstalled = false;
let configuredMaxOutput: number | undefined;

export function setMaxOutput(maxChars: number | undefined): void {
  configuredMaxOutput = maxChars;
}

export function getMaxOutput(): number | undefined {
  return configuredMaxOutput;
}

function installPipeGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const swallow = (error: Error): void => {
    if (!isEpipe(error)) throw error;
  };
  process.stdout.on("error", swallow);
  process.stderr.on("error", swallow);
}

function writeLine(stream: NodeJS.WriteStream, text: string): void {
  installPipeGuard();
  try {
    stream.write(text + "\n", (error) => {
      if (error && !isEpipe(error)) throw error;
    });
  } catch (error) {
    if (!isEpipe(error)) throw error;
  }
}

export function out(text: string): void {
  const capped =
    configuredMaxOutput !== undefined ? truncateOutput(text, configuredMaxOutput).text : text;
  writeLine(process.stdout, capped);
}

export function outUntrusted(text: string, options: BoundaryOptions = {}): void {
  const body =
    configuredMaxOutput !== undefined ? truncateOutput(text, configuredMaxOutput).text : text;
  writeLine(process.stdout, wrapContentBoundary(body, options));
}

export function outDialog(message: string, options: BoundaryOptions = {}): void {
  const body =
    configuredMaxOutput !== undefined ? truncateOutput(message, configuredMaxOutput).text : message;
  writeLine(process.stdout, wrapDialogBoundary(body, options));
}

export function formatJsonWithCap(value: unknown, maxChars?: number): string {
  const serialized =
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
  if (maxChars === undefined || maxChars <= 0 || serialized.length <= maxChars) return serialized;
  const marker = {
    _truncated: true,
    _originalLength: serialized.length,
    _maxOutput: maxChars,
    preview: serialized.slice(0, maxChars),
  };
  return JSON.stringify(marker, null, 2);
}

export function printJson(value: unknown): void {
  writeLine(process.stdout, formatJsonWithCap(value, configuredMaxOutput));
}

export function printUntrustedJson(value: unknown, options: BoundaryOptions = {}): void {
  const bounded = withBoundaryJson(value, options);
  writeLine(process.stdout, formatJsonWithCap(bounded, configuredMaxOutput));
}

/** One row per line, tab-separated: easy to read, easy to cut. */
export function printRows(rows: (string | number | undefined)[][]): void {
  for (const row of rows) out(row.map((cell) => String(cell ?? "")).join("\t"));
}

export function printError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  writeLine(process.stderr, message);
}

export function printUntrustedError(error: unknown, options: BoundaryOptions = {}): void {
  const raw = error instanceof Error ? error.message : String(error);
  const body =
    configuredMaxOutput !== undefined ? truncateOutput(raw, configuredMaxOutput).text : raw;
  writeLine(process.stderr, wrapErrorBoundary(body, options));
}
