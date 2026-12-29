// Parsing and applying the CLI `--max-output` cap to text/JSON command output.

export interface ParsedMaxOutput {
  maxOutput?: number;
  rest: string[];
}

/**
 * Extracts `--max-output <n>` or `--max-output=<n>` from an argument list without mutating it.
 */
export function parseMaxOutputFlag(argv: readonly string[]): ParsedMaxOutput {
  const rest: string[] = [];
  let maxOutput: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--max-output") {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error("INVALID_INPUT: --max-output requires a positive integer");
      }
      maxOutput = parsePositiveInt(next, "--max-output");
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-output=")) {
      maxOutput = parsePositiveInt(arg.slice("--max-output=".length), "--max-output");
      continue;
    }
    rest.push(arg);
  }
  return maxOutput !== undefined ? { maxOutput, rest } : { rest };
}

function parsePositiveInt(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`INVALID_INPUT: ${flag} must be a positive integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`INVALID_INPUT: ${flag} must be a positive integer`);
  }
  return value;
}

/** Caps a serialized output string cleanly without splitting UTF-16 surrogate pairs. */
export function capOutputString(
  output: string,
  maxOutput: number | undefined,
): { output: string; truncated: boolean; originalLength: number } {
  const originalLength = output.length;
  if (maxOutput === undefined || originalLength <= maxOutput) {
    return { output, truncated: false, originalLength };
  }
  let end = maxOutput;
  const last = output.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return {
    output: `${output.slice(0, end)}\n...[truncated ${originalLength - end} chars]`,
    truncated: true,
    originalLength,
  };
}
