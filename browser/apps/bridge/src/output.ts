// Output for the command line: a line of text, a JSON document, or a table of rows.
// A closed pipe (`| head`, `| jq` — on macOS, Linux and Windows alike) ends the command
// quietly: EPIPE is ignored everywhere here, never a stack trace or a non-zero exit.
function isEpipe(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EPIPE"
  );
}

let guardInstalled = false;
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
  writeLine(process.stdout, text);
}

export function printJson(value: unknown): void {
  out(typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value)));
}

/** One row per line, tab-separated: easy to read, easy to cut. */
export function printRows(rows: (string | number | undefined)[][]): void {
  for (const row of rows) out(row.map((cell) => String(cell ?? "")).join("\t"));
}

export function printError(error: unknown): void {
  writeLine(process.stderr, error instanceof Error ? error.message : String(error));
}
