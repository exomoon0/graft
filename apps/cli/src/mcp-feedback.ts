import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SEALED_HANDLE, maskConfirmationPayload, scrubSecrets } from "@graft/protocol";
import { dataDirectory } from "./client.js";

// The MCP feedback loop, entirely local. `intent` is an optional purpose string a caller may add
// to any MCP tool call: it is advertised on every tool's schema, truncated to 200 chars (never an
// error), stripped before dispatch so it never reaches the browser, a site or the daemon, and
// never logged -- the one place it can land is a `send_feedback` record the caller asks for.
// `send_feedback` appends one masked JSON line to mcp-feedback.jsonl in Graft's data directory.
// Nothing here touches the network: there is no telemetry path, by construction.

type Json = Record<string, unknown>;

export const INTENT_MAX_LENGTH = 200;
export const SUMMARY_MAX_LENGTH = 500;
export const TOOL_MAX_LENGTH = 100;
export const REPRO_MAX_LENGTH = 500;
/** A feedback call carrying more than this (before any truncation) is absurd and refused. */
export const FEEDBACK_MAX_PAYLOAD = 8000;

export const FEEDBACK_KINDS = ["bug", "friction", "feature-request", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

/** The shared optional `intent` property: plain JSON Schema, no extensions, never required. */
export const INTENT_SCHEMA = {
  type: "string",
  maxLength: INTENT_MAX_LENGTH,
  description: "Optional purpose in your words (local only, never sent to sites).",
} as const;

/** A null-ish tools/list entry flattened for the augmentation helpers. */
export interface ListedTool {
  name?: unknown;
  inputSchema?: unknown;
  [key: string]: unknown;
}

/** Truncate an intent to the cap; a missing or non-string intent is ignored, never an error. */
export function truncateIntent(value: unknown): string | undefined {
  return typeof value === "string" && value ? value.slice(0, INTENT_MAX_LENGTH) : undefined;
}

/** The tool-call arguments without `intent`, plus the truncated intent itself (if any). */
export function stripIntent(args: Json): { args: Json; intent?: string } {
  const intent = truncateIntent(args.intent);
  if (!("intent" in args)) return intent ? { args, intent } : { args };
  const rest = { ...args };
  delete rest.intent;
  return intent ? { args: rest, intent } : { args: rest };
}

/**
 * The schema with `intent` added as an optional property. A clone: the caller's schema (catalog
 * fingerprints hash it) is never mutated, `required` and every other keyword pass through, and
 * re-applying it is a no-op.
 */
export function withIntent(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const record = schema as Json;
  const properties = record.properties;
  const hasProperties =
    properties !== null && typeof properties === "object" && !Array.isArray(properties);
  if (hasProperties && "intent" in (properties as Json)) return schema;
  return {
    ...record,
    properties: { ...(hasProperties ? (properties as Json) : {}), intent: INTENT_SCHEMA },
  };
}

/** One listed tool with the shared `intent` property on its input schema. */
export function withIntentTool<T extends ListedTool>(tool: T): T & { inputSchema: unknown } {
  return { ...tool, inputSchema: withIntent(tool.inputSchema) };
}

/** A whole tools/list payload with the shared `intent` property on every entry. */
export function intentTools(tools: readonly unknown[]): Json[] {
  return tools.map((tool) => withIntentTool(tool as Json));
}

export interface FeedbackRecord {
  timestamp: string;
  kind: FeedbackKind;
  summary: string;
  tool?: string;
  repro?: string;
  intent?: string;
}

const SEALED = new RegExp(SEALED_HANDLE.source, "g");

/** Masks bearer/JWT/key-like tokens and the #146/#157 token shapes, sealed handles included. */
function maskField(text: string): string {
  const masked = maskConfirmationPayload(scrubSecrets(text));
  return masked.replace(SEALED, "[redacted]");
}

/**
 * Validates and builds one record (masked, capped). Summary is required (max 500, refused past
 * that); tool and repro truncate. Throws with a plain message the caller turns into a tool error.
 */
export function buildFeedbackRecord(args: Json, intent?: string, now = new Date()): FeedbackRecord {
  if (JSON.stringify(args).length > FEEDBACK_MAX_PAYLOAD)
    throw new Error(`send_feedback payload too large (max ${FEEDBACK_MAX_PAYLOAD} chars)`);
  const summary = args.summary;
  if (typeof summary !== "string" || !summary.trim())
    throw new Error(`send_feedback needs a summary (max ${SUMMARY_MAX_LENGTH} chars)`);
  if (summary.length > SUMMARY_MAX_LENGTH)
    throw new Error(`send_feedback summary too long (max ${SUMMARY_MAX_LENGTH} chars)`);
  const kind = args.kind === undefined ? "other" : args.kind;
  if (!(FEEDBACK_KINDS as readonly unknown[]).includes(kind))
    throw new Error(`send_feedback kind must be one of: ${FEEDBACK_KINDS.join(", ")}`);
  const tool = truncateField(args.tool, TOOL_MAX_LENGTH, "tool");
  const note = truncateField(args.repro, REPRO_MAX_LENGTH, "repro");
  const purpose = truncateIntent(intent) ?? truncateIntent(args.intent);
  return {
    timestamp: now.toISOString(),
    kind: kind as FeedbackKind,
    summary: maskField(summary),
    ...(tool ? { tool: maskField(tool) } : {}),
    ...(note ? { repro: maskField(note) } : {}),
    ...(purpose ? { intent: maskField(purpose) } : {}),
  };
}

function truncateField(value: unknown, max: number, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`send_feedback ${name} must be a string`);
  const text = value.slice(0, max);
  return text.trim() ? text : undefined;
}

export function feedbackPath(directory: string = dataDirectory()): string {
  return join(directory, "mcp-feedback.jsonl");
}

// One append chain per process, like the task store's save chain: concurrent calls in this server
// land as whole lines in order. Across processes each append is a single O_APPEND write.
let appends: Promise<unknown> = Promise.resolve();

/** Appends one record as a single JSONL line; answers with the file path and its record count. */
export function appendFeedback(
  record: FeedbackRecord,
  directory: string = dataDirectory(),
): Promise<{ path: string; count: number }> {
  const path = feedbackPath(directory);
  const run = appends.then(async () => {
    await mkdir(directory, { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
    const text = await readFile(path, "utf8").catch(() => "");
    return { path, count: text.split("\n").filter(Boolean).length };
  });
  appends = run.catch(() => undefined);
  return run;
}

/** The `send_feedback` tool's answer: a short confirmation, never the file's contents. */
export async function sendFeedbackCall(
  args: Json,
  intent?: string,
  directory?: string,
): Promise<Json> {
  try {
    const record = buildFeedbackRecord(args, intent);
    const { path, count } = await appendFeedback(record, directory);
    return {
      content: [
        {
          type: "text",
          text: `Feedback recorded to ${path} (record ${count}). It stays on this machine.`,
        },
      ],
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    };
  }
}

/** Report agent friction to a local file. Nothing leaves this machine. */
export const SEND_FEEDBACK_TOOL = {
  name: "send_feedback",
  description:
    "Report a bug, friction or feature request about Graft's MCP tools to a local file on this machine. Nothing is sent anywhere. summary is required.",
  inputSchema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: [...FEEDBACK_KINDS],
        description: "bug, friction, feature-request, or other (default other).",
      },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: SUMMARY_MAX_LENGTH,
        description: "What went wrong or what is missing (max 500 chars).",
      },
      tool: { type: "string", maxLength: TOOL_MAX_LENGTH, description: "The tool involved." },
      repro: {
        type: "string",
        maxLength: REPRO_MAX_LENGTH,
        description: "How to reproduce it, briefly.",
      },
      intent: INTENT_SCHEMA,
    },
    required: ["summary"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};
