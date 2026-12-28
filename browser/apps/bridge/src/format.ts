// Turns a cell result into text for an agent, plus the screenshots it captured.
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  truncateOutput,
  wrapContentBoundary,
  wrapDialogBoundary,
  wrapErrorBoundary,
} from "@browserkit/protocol";

type Json = Record<string, unknown>;
const MAX_TEXT = DEFAULT_MAX_OUTPUT_CHARS;

export interface FormatResultOptions {
  maxOutput?: number;
  boundary?: boolean;
  origin?: string;
}

export function formatResult(
  result: Json,
  options: FormatResultOptions = {},
): {
  text: string;
  images: { data: string; mimeType: string }[];
  truncated?: boolean;
  originalLength?: number;
} {
  const parts: string[] = [];
  const wrap = options.boundary === true;
  const origin = options.origin;
  if (typeof result.output === "string" && result.output.trim()) {
    const trimmed = result.output.trimEnd();
    parts.push(wrap ? wrapContentBoundary(trimmed, origin ? { origin } : {}) : trimmed);
  }
  if (result.value !== undefined) {
    const rendered = stringify(result.value);
    parts.push("→ " + (wrap ? wrapContentBoundary(rendered, origin ? { origin } : {}) : rendered));
  }
  if (Array.isArray(result.dialogs) && result.dialogs.length > 0) {
    for (const dialog of result.dialogs) {
      const msg = typeof dialog === "string" ? dialog : stringify(dialog);
      parts.push(wrap ? wrapDialogBoundary(msg, origin ? { origin } : {}) : `dialog: ${msg}`);
    }
  }
  if (result.error) {
    const errText = String(result.error);
    parts.push(wrap ? wrapErrorBoundary(errText, origin ? { origin } : {}) : "Error: " + errText);
  }
  if (result.reset) parts.push("(The REPL was reset; variables from earlier cells are gone.)");
  const stats = result.tabStats as
    | { opened?: number; closed?: number; mine?: number[]; total?: number; popups?: number }
    | undefined;
  if (stats)
    parts.push(
      `tabs: opened ${stats.opened ?? 0}, closed ${stats.closed ?? 0}, mine ${stats.mine?.length ?? 0}` +
        `${stats.mine?.length ? ` (${stats.mine.join(", ")})` : ""}, total ${stats.total ?? 0}` +
        `${stats.popups ? `; popups: ${stats.popups} parked` : ""}`,
    );
  let text = parts.join("\n") || "(no output)";
  if (typeof result.runLog === "string") text += "\nrun log: " + result.runLog;
  const cap = options.maxOutput ?? MAX_TEXT;
  const capped = truncateOutput(text, cap);
  text = capped.text;
  const images = ((result.steps as Json[] | undefined) ?? [])
    .map((step) => step.result as Json | undefined)
    .filter(
      (item): item is Json => item?.kind === "screenshot" && typeof item.dataBase64 === "string",
    )
    .slice(-3)
    .map((item) => ({
      data: String(item.dataBase64),
      mimeType: String(item.mimeType ?? "image/png"),
    }));
  return {
    text,
    images,
    ...(capped.truncated ? { truncated: true, originalLength: capped.originalLength } : {}),
  };
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
