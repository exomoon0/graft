// JSON-RPC and tool-result shapes the MCP server answers with.
import {
  truncateOutput,
  withBoundaryJson,
  wrapContentBoundary,
  wrapErrorBoundary,
  type BoundaryOptions,
} from "@graft/protocol";
import { rpcError } from "./mcp-resources.js";

type Json = Record<string, unknown>;

export interface TextReplyOptions extends BoundaryOptions {
  /** Wrap untrusted page-sourced text in CSPRNG-nonce markers or attach `_boundary` in JSON. */
  boundary?: boolean;
  /** Optional character cap for the returned text (honest truncation marker). */
  maxOutput?: number;
}

export function text(
  value: unknown,
  options: TextReplyOptions = {},
): {
  content: { type: string; text: string }[];
  isError: boolean;
} {
  let rendered: string;
  if (typeof value === "string") {
    const capped =
      options.maxOutput !== undefined ? truncateOutput(value, options.maxOutput).text : value;
    rendered = options.boundary ? wrapContentBoundary(capped, options) : capped;
  } else {
    const payload = options.boundary ? withBoundaryJson(value, options) : value;
    const raw = JSON.stringify(payload, null, 2) ?? String(payload);
    rendered = options.maxOutput !== undefined ? truncateOutput(raw, options.maxOutput).text : raw;
  }
  return {
    content: [{ type: "text", text: rendered }],
    isError: false,
  };
}

export function reply(id: unknown, result?: unknown, error?: unknown): Json {
  return error === undefined
    ? { jsonrpc: "2.0", id, result }
    : { jsonrpc: "2.0", id, error: rpcError(error) };
}

/**
 * A tool call that fails answers an error result instead of breaking the session: browser and
 * site failures are an expected part of an agent's day.
 */
export async function runToolSafely(
  run: () => Promise<unknown>,
  wrap: (message: string) => { content: { type: string; text: string }[] },
  options: BoundaryOptions & { boundary?: boolean } = {},
): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = options.boundary ? wrapErrorBoundary(raw, options) : raw;
    return { ...wrap(message), isError: true };
  }
}
