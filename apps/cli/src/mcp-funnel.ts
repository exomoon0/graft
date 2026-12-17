import { spawn } from "node:child_process";
import { findOnPath } from "@graft/utilities";
import { redactSecret } from "./mcp-expose.js";

// Built-in permanent URL for `graft mcp --http --funnel`: detects the tailscale binary, checks
// `tailscale status --json`, turns on Tailscale Funnel for the loopback MCP port, and returns the
// permanent https://<node>.<tailnet>.ts.net/mcp URL. Funnel is configured in tailscaled (no child
// process is left behind); it persists across Graft exits unless --teardown calls `funnel reset`.

export const TAILSCALE_INSTALL_HINT =
  "Install Tailscale from https://tailscale.com/download, sign in with `tailscale up`, then retry.";

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: (Error & { code?: string }) | undefined;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<CommandResult>;

const MAX_CAPTURE = 64 * 1024;

/** Default subprocess runner: bounded capture, timeout and abort both kill the child. */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error: error as Error });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const kill = () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    };
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      kill();
      finish({ status: null, stdout, stderr, error: new Error("command aborted") });
    };
    if (options.signal?.aborted) {
      kill();
      resolve({ status: null, stdout: "", stderr: "", error: new Error("command aborted") });
      return;
    }
    const timer = setTimeout(() => {
      kill();
      finish({ status: null, stdout, stderr, error: new Error("command timed out") });
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString();
    });
    child.once("error", (error) => finish({ status: null, stdout, stderr, error }));
    child.once("close", (code) => finish({ status: code, stdout, stderr }));
  });

export interface TailscaleStatus {
  dnsName: string;
  backendState: string;
}

function assertTailscaleRunning(backendState: string): void {
  if (backendState === "NeedsLogin")
    throw new Error("Tailscale is not logged in. Run `tailscale up` and sign in, then retry.");
  if (backendState === "Stopped")
    throw new Error("Tailscale is stopped. Run `tailscale up`, then retry.");
  if (backendState !== "Running")
    throw new Error(
      `Tailscale is not connected (state: ${backendState}). Run \`tailscale up\`, then retry.`,
    );
}

function tailscaleSelf(record: Record<string, unknown>): Record<string, unknown> {
  return record.Self && typeof record.Self === "object" && !Array.isArray(record.Self)
    ? (record.Self as Record<string, unknown>)
    : {};
}

function tailscaleDnsName(self: Record<string, unknown>): string {
  if (self.Online === false)
    throw new Error(
      "This machine is offline in Tailscale. Bring Tailscale online with `tailscale up`, then retry.",
    );
  const rawName = typeof self.DNSName === "string" ? self.DNSName.trim() : "";
  const dnsName = rawName.replace(/\.+$/, "");
  if (!dnsName)
    throw new Error(
      "Tailscale did not report a MagicDNS name for this machine. Enable MagicDNS and HTTPS certificates in the Tailscale admin console, then retry.",
    );
  if (!/^[A-Za-z0-9.-]+$/.test(dnsName))
    throw new Error(`Tailscale returned an invalid MagicDNS name: ${dnsName}`);
  return dnsName;
}

/** Parses `tailscale status --json` into the MagicDNS name, or a clear login/offline error. */
export function parseTailscaleStatus(input: unknown): TailscaleStatus {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      throw new Error("tailscale status returned invalid JSON; is the Tailscale CLI healthy?", {
        cause: error,
      });
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("tailscale status returned an unexpected response");
  const record = parsed as Record<string, unknown>;
  const backendState =
    typeof record.BackendState === "string" && record.BackendState
      ? record.BackendState
      : "unknown";
  assertTailscaleRunning(backendState);
  const dnsName = tailscaleDnsName(tailscaleSelf(record));
  return { dnsName, backendState };
}

/** The public https://<node>.<tailnet>.ts.net base URL in funnel output, if printed. */
export function extractFunnelUrl(text: string): string | undefined {
  return /https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.ts\.net(?::\d+)?/i.exec(text)?.[0];
}

/** The admin-console enable link Tailscale prints when Funnel is disabled for the tailnet. */
export function extractFunnelEnableUrl(text: string): string | undefined {
  const match = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i.exec(text);
  return match?.[0]?.replace(/[.,;:]+$/, "");
}

export interface StartTailscaleFunnelDeps {
  findOnPath?: (name: string) => Promise<string | undefined>;
  run?: CommandRunner;
  signal?: AbortSignal;
  secret?: string;
  timeoutMs?: number;
}

export interface StartedFunnel {
  publicUrl: string;
  mcpUrl: string;
  hostname: string;
  dnsName: string;
}

interface CommandContext {
  binary: string;
  run: CommandRunner;
  timeoutMs: number;
  signal?: AbortSignal;
  redact: (text: string) => string;
}

function outputOf(result: CommandResult): string {
  return [result.stdout, result.stderr]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

async function resolveTailscaleBinary(deps: StartTailscaleFunnelDeps): Promise<string> {
  const find = deps.findOnPath ?? findOnPath;
  let binary: string | undefined;
  try {
    binary = await find("tailscale");
  } catch {
    binary = undefined;
  }
  if (!binary)
    throw new Error(`tailscale is not installed or not on PATH.\n${TAILSCALE_INSTALL_HINT}`);
  return binary;
}

async function readTailscaleStatus(context: CommandContext): Promise<TailscaleStatus> {
  const result = await context.run(context.binary, ["status", "--json"], {
    timeoutMs: context.timeoutMs,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (result.error?.code === "ENOENT")
    throw new Error(`tailscale is not available.\n${TAILSCALE_INSTALL_HINT}`, {
      cause: result.error,
    });
  if (result.error)
    throw new Error(
      `tailscale status could not run: ${context.redact(result.error.message)}. Run \`tailscale up\`, then retry.`,
      { cause: result.error },
    );
  if (result.status !== 0) {
    const detail = context.redact(outputOf(result) || `exit code ${String(result.status)}`);
    throw new Error(
      `Tailscale is not ready: ${detail}. Is Tailscale running? Run \`tailscale up\`, then retry.`,
    );
  }
  try {
    return parseTailscaleStatus(result.stdout);
  } catch (error) {
    throw new Error(context.redact(error instanceof Error ? error.message : String(error)), {
      cause: error,
    });
  }
}

async function enableFunnel(context: CommandContext, port: number): Promise<string> {
  const result = await context.run(context.binary, ["funnel", "--bg", String(port)], {
    timeoutMs: context.timeoutMs,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (result.error?.code === "ENOENT")
    throw new Error(`tailscale is not available.\n${TAILSCALE_INSTALL_HINT}`, {
      cause: result.error,
    });
  const combined = outputOf(result);
  const enableUrl = extractFunnelEnableUrl(combined);
  const disabled =
    result.status !== 0 ||
    Boolean(enableUrl) ||
    /funnel is not enabled|not enabled on your tailnet/i.test(combined);
  if (!disabled) return combined;
  if (enableUrl)
    throw new Error(
      "Tailscale Funnel is not enabled for this tailnet. Open this link to enable it (a tailnet admin may need to approve Funnel in the Tailscale admin console), then retry:\n" +
        `${enableUrl}\n${context.redact(combined)}`,
    );
  const detail = context.redact(
    outputOf(result) || result.error?.message || `exit code ${String(result.status)}`,
  );
  throw new Error(`Tailscale Funnel could not be enabled: ${detail}`);
}

/** Detects Tailscale, verifies it is online, enables Funnel for `port`, and returns the URL. */
export async function startTailscaleFunnel(
  port: number,
  deps: StartTailscaleFunnelDeps = {},
): Promise<StartedFunnel> {
  const binary = await resolveTailscaleBinary(deps);
  const context: CommandContext = {
    binary,
    run: deps.run ?? runCommand,
    timeoutMs: deps.timeoutMs ?? 20_000,
    ...(deps.signal ? { signal: deps.signal } : {}),
    redact: (text) => redactSecret(text, deps.secret),
  };
  const status = await readTailscaleStatus(context);
  const output = await enableFunnel(context, port);
  const parsedUrl = extractFunnelUrl(output);
  const base = parsedUrl ?? `https://${status.dnsName}`;
  let hostname: string;
  try {
    hostname = new URL(base).hostname;
  } catch {
    throw new Error("Tailscale Funnel returned an invalid public URL");
  }
  const publicUrl = `https://${hostname}`;
  return { publicUrl, mcpUrl: `${publicUrl}/mcp`, hostname, dnsName: status.dnsName };
}

/** Removes the persistent Funnel mapping (`tailscale funnel reset`) for --teardown. */
export async function stopTailscaleFunnel(
  deps: Pick<StartTailscaleFunnelDeps, "findOnPath" | "run" | "signal" | "timeoutMs"> = {},
): Promise<boolean> {
  const find = deps.findOnPath ?? findOnPath;
  const run = deps.run ?? runCommand;
  let binary: string | undefined;
  try {
    binary = await find("tailscale");
  } catch {
    binary = undefined;
  }
  if (!binary) return false;
  const result = await run(binary, ["funnel", "reset"], {
    timeoutMs: deps.timeoutMs ?? 20_000,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return !result.error && result.status === 0;
}
