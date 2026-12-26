import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CliCapability } from "@graft/domain";
import {
  MCP_PROTOCOLS,
  isModernMcp,
  mcpDiscoverResult,
  mcpListResult,
  mcpResult,
} from "@graft/protocol";
import { parseRegistry } from "./capability-parsing.js";
import {
  HELP_TIMEOUT_MS,
  MAX_ARGUMENTS,
  MAX_ARGUMENT_LENGTH,
  RUN_TIMEOUT_MS,
  readArguments,
  resolveRegisteredExecutable,
  runRegisteredCli,
} from "./cli-mcp-process.js";

const VERSION = "1.0.0";
/** How many commands may wait behind the single running CLI command before calls fail fast. */
export const MAX_CLI_QUEUE = 8;
/** How long a queued command waits behind the active command before it fails fast. */
export const MAX_CLI_QUEUE_WAIT_MS = 30_000;

const TOOL_DEFINITIONS = [
  {
    name: "cli_catalog",
    description: "List only the CLI capabilities explicitly registered in Graft.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cli_help",
    description: "Run the fixed --help probe for one explicitly registered CLI.",
    inputSchema: {
      type: "object",
      properties: { capabilityId: { type: "string", minLength: 1, maxLength: 64 } },
      required: ["capabilityId"],
      additionalProperties: false,
    },
  },
  {
    name: "cli_run",
    description:
      "Run an explicitly registered non-interactive CLI with separate argv items and its registered cwd. Output is bounded and commands time out after 30 seconds; login and TUI flows are unsupported.",
    inputSchema: {
      type: "object",
      properties: {
        capabilityId: { type: "string", minLength: 1, maxLength: 64 },
        args: {
          type: "array",
          maxItems: MAX_ARGUMENTS,
          items: { type: "string", maxLength: MAX_ARGUMENT_LENGTH },
        },
      },
      required: ["capabilityId"],
      additionalProperties: false,
    },
  },
  {
    name: "cli_status",
    description:
      "Show the CLI bridge's running command and bounded FIFO queue (read-only visibility).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
] as const;

type RequestId = string | number;
type JsonRecord = Record<string, unknown>;

export interface CliQueueLease {
  /** How long this command waited in the queue before it started. */
  queueWaitMs: number;
  /** Its 1-based position when it joined the queue (0 when it started at once). */
  position: number;
  release: () => void;
}

export interface CliQueueSnapshot {
  active: {
    requestId: RequestId;
    label: string;
    startedAt: string;
    runningMs: number;
  } | null;
  queued: Array<{
    position: number;
    requestId: RequestId;
    label: string;
    waitingMs: number;
  }>;
  queueLength: number;
  maxQueue: number;
  waitTimeoutMs: number;
}

export interface CliCommandQueueOptions {
  maxQueue?: number;
  waitMs?: number;
  now?: () => number;
}

interface ActiveEntry {
  id: RequestId;
  label: string;
  startedAt: number;
}

interface WaitingEntry {
  id: RequestId;
  label: string;
  enqueuedAt: number;
  position: number;
  signal: AbortSignal;
  resolve: (lease: CliQueueLease) => void;
  reject: (error: Error) => void;
  onAbort: () => void;
  timer?: NodeJS.Timeout;
}

/**
 * One bounded FIFO slot for registered CLI commands. Acquisition is synchronous before its first
 * await, so two concurrent requests can never both pass a check-then-set race and spawn two
 * commands (a duplicate write). Queue state is visible through snapshot()/cli_status and busy errors.
 */
export class CliCommandQueue {
  private active: ActiveEntry | undefined;
  private readonly waiting: WaitingEntry[] = [];
  private readonly maxQueue: number;
  private readonly waitMs: number;
  private readonly now: () => number;

  constructor(options: CliCommandQueueOptions = {}) {
    this.maxQueue = Math.max(0, options.maxQueue ?? MAX_CLI_QUEUE);
    this.waitMs = Math.max(1, options.waitMs ?? MAX_CLI_QUEUE_WAIT_MS);
    this.now = options.now ?? Date.now;
  }

  acquire(id: RequestId, label: string, signal: AbortSignal): Promise<CliQueueLease> {
    if (signal.aborted)
      return Promise.reject(
        new Error("MCP_REQUEST_CANCELLED: the CLI command was cancelled before it started."),
      );
    if (!this.active) {
      const entry: ActiveEntry = { id, label, startedAt: this.now() };
      this.active = entry;
      return Promise.resolve(this.lease(entry, 0, 0));
    }
    if (this.waiting.length >= this.maxQueue)
      return Promise.reject(new Error(`CLI_BRIDGE_QUEUE_FULL: ${this.summary()}. Retry later.`));
    return new Promise<CliQueueLease>((resolveLease, reject) => {
      const position = this.waiting.length + 1;
      const entry: WaitingEntry = {
        id,
        label,
        enqueuedAt: this.now(),
        position,
        signal,
        resolve: resolveLease,
        reject,
        onAbort: () => {
          if (!this.removeWaiting(entry)) return;
          this.cleanup(entry);
          entry.reject(new Error("MCP_REQUEST_CANCELLED: the queued CLI command was cancelled."));
        },
      };
      entry.timer = setTimeout(() => {
        if (!this.removeWaiting(entry)) return;
        this.cleanup(entry);
        entry.reject(
          new Error(
            `CLI_BRIDGE_QUEUE_TIMEOUT: waited ${this.waitMs} ms behind ${this.active?.label ?? "the active command"}; ${this.summary()}.`,
          ),
        );
      }, this.waitMs);
      entry.timer.unref?.();
      signal.addEventListener("abort", entry.onAbort, { once: true });
      this.waiting.push(entry);
    });
  }

  snapshot(): CliQueueSnapshot {
    const now = this.now();
    return {
      active: this.active
        ? {
            requestId: this.active.id,
            label: this.active.label,
            startedAt: new Date(this.active.startedAt).toISOString(),
            runningMs: now - this.active.startedAt,
          }
        : null,
      queued: this.waiting.map((entry, index) => ({
        position: index + 1,
        requestId: entry.id,
        label: entry.label,
        waitingMs: now - entry.enqueuedAt,
      })),
      queueLength: this.waiting.length,
      maxQueue: this.maxQueue,
      waitTimeoutMs: this.waitMs,
    };
  }

  private lease(entry: ActiveEntry, queueWaitMs: number, position: number): CliQueueLease {
    let released = false;
    return {
      queueWaitMs,
      position,
      release: () => {
        if (released) return;
        released = true;
        if (this.active !== entry) return;
        this.active = undefined;
        this.promote();
      },
    };
  }

  private promote(): void {
    if (this.active) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.cleanup(next);
    const active: ActiveEntry = { id: next.id, label: next.label, startedAt: this.now() };
    this.active = active;
    next.resolve(this.lease(active, this.now() - next.enqueuedAt, next.position));
  }

  private removeWaiting(entry: WaitingEntry): boolean {
    const index = this.waiting.indexOf(entry);
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    return true;
  }

  private cleanup(entry: WaitingEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.signal.removeEventListener("abort", entry.onAbort);
  }

  private summary(): string {
    const running = this.active
      ? `active=${this.active.label} runningMs=${this.now() - this.active.startedAt}`
      : "active=none";
    return `${running} queued=${this.waiting.length}/${this.maxQueue} waitTimeoutMs=${this.waitMs}`;
  }
}

export function startCliMcpBridge(
  registryPath: string,
  queue: CliCommandQueue = new CliCommandQueue(),
): void {
  const pending = new Map<RequestId, AbortController>();
  const cancelled = new Set<RequestId>();
  // A pooled connection may speak the modern era (per-request _meta) or the older initialize era.
  const state = { modern: false };
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    void handleLine(line, registryPath, pending, cancelled, state, queue);
  });
  input.on("close", () => {
    for (const [id, controller] of pending) {
      cancelled.add(id);
      controller.abort();
    }
  });
}

/** A modern request keeps the modern result shape; an initialize handshake keeps the old one. */
function learnState(method: string, params: JsonRecord, state: { modern: boolean }): void {
  if (isModernMcp(method, params)) state.modern = true;
  if (method === "initialize") state.modern = false;
}

async function handleLine(
  line: string,
  registryPath: string,
  pending: Map<RequestId, AbortController>,
  cancelled: Set<RequestId>,
  state: { modern: boolean },
  queue: CliCommandQueue,
): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line) as unknown;
  } catch {
    writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    if (isRecord(message) && isRequestId(message.id))
      writeMessage({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32600, message: "Invalid request" },
      });
    return;
  }
  const params = isRecord(message.params) ? message.params : {};
  learnState(message.method, params, state);
  if (handleNotification(message, pending, cancelled)) return;
  if (!isRequestId(message.id)) return;
  const id = message.id;
  const modern = state.modern;
  try {
    const result = await dispatchRequest(
      message,
      id,
      registryPath,
      pending,
      cancelled,
      queue,
      modern,
    );
    answerRequest(id, result, modern, cancelled);
  } catch (error) {
    answerError(id, error, cancelled);
  }
}

/** A cancelled call gets no answer: its signal covered the whole reply, so nothing is replayed. */
function answerRequest(
  id: RequestId,
  result: unknown,
  modern: boolean,
  cancelled: Set<RequestId>,
): void {
  if (result === METHOD_NOT_FOUND || cancelled.delete(id)) return;
  writeMessage({ jsonrpc: "2.0", id, result: mcpResult(result as JsonRecord, modern) });
}

function answerError(id: RequestId, error: unknown, cancelled: Set<RequestId>): void {
  if (cancelled.delete(id)) return;
  writeMessage({ jsonrpc: "2.0", id, error: { code: -32603, message: safeError(error) } });
}

async function callTool(
  id: RequestId,
  name: string,
  args: JsonRecord,
  registryPath: string,
  signal: AbortSignal,
  queue: CliCommandQueue,
): Promise<JsonRecord> {
  if (name === "cli_status") return textResult(JSON.stringify(queue.snapshot(), null, 2));
  if (name === "cli_catalog") return catalogResult(registryPath);
  if (name !== "cli_help" && name !== "cli_run")
    return textResult(`Unknown CLI bridge tool '${name}'.`, true);
  const capabilityId = readString(args.capabilityId, "capabilityId", 64);
  const capability = (await readRegisteredCliCapabilities(registryPath)).find(
    (candidate) => candidate.id === capabilityId,
  );
  if (!capability) return textResult(`CLI capability '${capabilityId}' is not registered.`, true);
  const commandArgs = name === "cli_help" ? ["--help"] : readArguments(args.args);
  const executable = resolveRegisteredExecutable(
    capability.launcher.executable,
    capability.launcher.workingDirectory,
  );
  const workingDirectory = resolve(capability.launcher.workingDirectory ?? process.cwd());
  const lease = await queue.acquire(id, `${name}:${capabilityId}`, signal);
  try {
    if (signal.aborted)
      throw new Error("MCP_REQUEST_CANCELLED: the CLI command was cancelled before it started.");
    const result = await runRegisteredCli({
      executable,
      args: commandArgs,
      workingDirectory,
      timeoutMs: name === "cli_help" ? HELP_TIMEOUT_MS : RUN_TIMEOUT_MS,
      signal,
    });
    const payload = {
      capabilityId,
      ...result,
      ...(lease.queueWaitMs > 0 ? { queueWaitMs: lease.queueWaitMs } : {}),
    };
    return textResult(JSON.stringify(payload) ?? "null", cliFailed(result));
  } finally {
    lease.release();
  }
}

async function catalogResult(registryPath: string): Promise<JsonRecord> {
  const capabilities = await readRegisteredCliCapabilities(registryPath);
  return textResult(
    JSON.stringify(
      capabilities.map(({ id, displayName, description, launcher, verification }) => ({
        id,
        displayName,
        description,
        executable: launcher.executable,
        workingDirectory: launcher.workingDirectory,
        verification,
      })),
    ) ?? "null",
  );
}

async function readRegisteredCliCapabilities(registryPath: string): Promise<CliCapability[]> {
  const parsed = parseRegistry(await readFile(registryPath, "utf8"));
  return parsed.capabilities.filter(
    (capability): capability is CliCapability => capability.kind === "cli",
  );
}

function textResult(text: string, isError = false): JsonRecord {
  return { content: [{ type: "text", text }], isError };
}

function writeMessage(message: JsonRecord): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function safeError(error: unknown): string {
  const text = error instanceof Error ? error.message : "CLI bridge request failed.";
  return text.replace(/[\r\n\0]/g, " ").slice(0, 300);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function readString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength)
    throw new Error(`${name} is invalid.`);
  return value.trim();
}

async function main(): Promise<void> {
  const registryFlag = process.argv.indexOf("--registry");
  const registryPath = registryFlag >= 0 ? process.argv[registryFlag + 1] : undefined;
  if (!registryPath) throw new Error("--registry requires an explicit registry path.");
  startCliMcpBridge(resolve(registryPath));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${safeError(error)}\n`);
    process.exitCode = 1;
  });
}

const METHOD_NOT_FOUND = Symbol("method-not-found");
async function dispatchRequest(
  message: JsonRecord,
  id: RequestId,
  registryPath: string,
  pending: Map<RequestId, AbortController>,
  cancelled: Set<RequestId>,
  queue: CliCommandQueue,
  modern: boolean,
): Promise<unknown> {
  let result: unknown;
  if (message.method === "initialize") {
    const params = isRecord(message.params) ? message.params : {};
    const asked = params.protocolVersion;
    const version = MCP_PROTOCOLS.find((candidate) => candidate === asked) ?? MCP_PROTOCOLS[0];
    result = {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "graft-cli", version: VERSION },
    };
  } else if (message.method === "server/discover") {
    result = mcpDiscoverResult({ name: "graft-cli", version: VERSION }, undefined, {
      tools: { listChanged: false },
    });
  } else if (message.method === "ping") {
    result = mcpResult({}, modern);
  } else if (message.method === "tools/list") {
    result = mcpListResult({ tools: TOOL_DEFINITIONS }, modern);
  } else if (message.method === "tools/call") {
    result = await dispatchToolCall(message, id, registryPath, pending, cancelled, queue);
  } else if (message.method === "resources/list") {
    result = mcpListResult({ resources: [] }, modern);
  } else if (message.method === "prompts/list") {
    result = mcpListResult({ prompts: [] }, modern);
  } else {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(message.method).slice(0, 120)}` },
    });
    return METHOD_NOT_FOUND;
  }

  return result;
}

async function dispatchToolCall(
  message: JsonRecord,
  id: RequestId,
  registryPath: string,
  pending: Map<RequestId, AbortController>,
  cancelled: Set<RequestId>,
  queue: CliCommandQueue,
): Promise<unknown> {
  const params = isRecord(message.params) ? message.params : {};
  if (typeof params.name !== "string") throw new Error("A CLI bridge tool name is required.");
  if (pending.has(id))
    throw new Error("MCP_DUPLICATE_REQUEST: this request id is already in flight.");
  const args = isRecord(params.arguments) ? params.arguments : {};
  const controller = new AbortController();
  pending.set(id, controller);
  if (cancelled.has(id)) controller.abort();
  try {
    return await callTool(id, params.name, args, registryPath, controller.signal, queue);
  } finally {
    pending.delete(id);
  }
}

function cliFailed(result: {
  cancelled: boolean;
  timedOut: boolean;
  exitCode: number | null;
}): boolean {
  return result.cancelled || result.timedOut || result.exitCode !== 0;
}

function handleNotification(
  message: JsonRecord,
  pending: Map<RequestId, AbortController>,
  cancelled: Set<RequestId>,
): boolean {
  if (message.method === "notifications/initialized") return true;
  if (message.method === "notifications/cancelled") {
    const params = isRecord(message.params) ? message.params : {};
    if (isRequestId(params.requestId)) {
      const controller = pending.get(params.requestId);
      if (controller) {
        // Abort only an in-flight request (queued or running), and mark that exact request so
        // no result is written for it: a cancelled write is never replayed. Unknown ids are
        // ignored, so a stale cancel can never poison a later request that reuses the id.
        cancelled.add(params.requestId);
        controller.abort();
      }
    }
    return true;
  }
  return false;
}
