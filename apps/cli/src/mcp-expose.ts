import { has, type Args } from "browserkit/dist/args.js";
import { createToken } from "./mcp-tokens.js";

// Shared flag validation, token handling and redaction for `graft mcp --http --tunnel|--funnel`.
// Both modes are remote exposure, so they always require a bearer token: an environment secret
// (GRAFT_MCP_HTTP_TOKEN) or a freshly minted per-client token stored as a 0600 hash file.

export type ExposeMode = "tunnel" | "funnel";

export function validateExposeFlags(args: Args): ExposeMode | undefined {
  const tunnel = has(args, "tunnel");
  const funnel = has(args, "funnel");
  if (tunnel && funnel)
    throw new Error("--tunnel and --funnel cannot be used together; choose one exposure mode.");
  if ((tunnel || funnel) && !has(args, "http"))
    throw new Error(
      "--tunnel and --funnel require --http (they expose the Streamable HTTP server).",
    );
  if (has(args, "teardown") && !funnel) throw new Error("--teardown only applies with --funnel.");
  return tunnel ? "tunnel" : funnel ? "funnel" : undefined;
}

/** Hides secrets from child-process output and logs. Console copy lines print the token on purpose. */
export function redactSecret(text: string, secret?: string): string {
  let redacted = text;
  if (secret) redacted = redacted.split(secret).join("[redacted]");
  redacted = redacted.replace(/(Bearer\s+)[^\s"'<>]+/gi, "$1[redacted]");
  redacted = redacted.replace(
    /\bgraft_(?:mcp|oauth|refresh|code|secret|client)_[A-Za-z0-9_-]+/g,
    "[redacted]",
  );
  return redacted;
}

export interface ExposeToken {
  token: string;
  source: "env" | "generated";
  clientName?: string;
}

/**
 * The bearer token remote exposure uses. GRAFT_MCP_HTTP_TOKEN wins; otherwise a fresh per-mode
 * client token is minted (the raw value is returned once for console copy, only its hash is
 * stored in the 0600 token file).
 */
export async function prepareExposeToken(
  mode: ExposeMode,
  env: NodeJS.ProcessEnv = process.env,
  tokensDirectory?: string,
): Promise<ExposeToken> {
  const envToken = env.GRAFT_MCP_HTTP_TOKEN?.trim();
  if (envToken) return { token: envToken, source: "env" };
  const clientName = `mcp-${mode}`;
  const token = await createToken(clientName, tokensDirectory);
  return { token, source: "generated", clientName };
}

/** The copy-ready lines printed once the public URL is ready. Never embeds the token in the URL. */
export function exposeLines(options: {
  mode: ExposeMode;
  mcpUrl: string;
  token: string;
  teardown?: boolean;
}): string[] {
  const origin = new URL(options.mcpUrl).origin;
  const lines = [
    `Public MCP URL: ${options.mcpUrl}`,
    `OAuth discovery: ${origin}/.well-known/oauth-protected-resource (native sign-in for OAuth-capable MCP clients)`,
    `Authorization: Bearer ${options.token}`,
  ];
  if (options.mode === "tunnel") {
    lines.push(
      "Quick tunnel: this URL is temporary and is torn down when this command exits (Ctrl-C stops it).",
    );
  } else {
    lines.push(
      options.teardown
        ? "Tailscale Funnel will be removed when this command exits (--teardown)."
        : "Tailscale Funnel is persistent: it keeps forwarding this URL after Graft stops. Turn it off with `tailscale funnel reset`.",
    );
  }
  return lines;
}
