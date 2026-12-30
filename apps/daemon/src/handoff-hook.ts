// Optional local notification hook for hand-off lifecycle events (started/done/revoked/expired/closed).
// Off by default; zero third-party cloud dependency. Payloads are strictly redacted and never
// contain tokens, cookies, URLs, or page contents.
import { execFile } from "node:child_process";
import {
  postPinned,
  resolveWebhook,
  type Pinned,
  type PostResult,
  type Resolve,
} from "./webhook-guard.js";

export type HandoffHookEventName =
  | "handoff.started"
  | "handoff.done"
  | "handoff.revoked"
  | "handoff.cancelled"
  | "handoff.expired"
  | "handoff.closed";

export interface HandoffHookPayload {
  event: HandoffHookEventName;
  sessionId: string;
  at: string;
  expiresAt?: string;
  reason?: string;
  revision?: number;
  /** Always true: lifecycle events never imply approval. */
  verificationRequired: true;
  /** Always false: the waiting agent must re-verify actual page state. */
  approved: false;
}

export interface HandoffHookConfig {
  webhookUrl?: string;
  command?: string[];
  timeoutMs: number;
}

export interface HandoffHookDeps {
  resolve?: Resolve;
  post?: (
    pinned: Pinned,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ) => Promise<PostResult>;
  runCommand?: (file: string, args: string[], input: string, timeoutMs: number) => void;
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 3_000;

function validWebhookUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("INVALID_INPUT: GRAFT_HANDOFF_HOOK_URL must be an http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("INVALID_INPUT: GRAFT_HANDOFF_HOOK_URL must be an http(s) URL");
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("INVALID_INPUT: GRAFT_HANDOFF_HOOK_URL must not carry credentials or query");
  return parsed.toString();
}

function parseCommand(raw: string | undefined): string[] | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.startsWith("[")) {
    const parsed = JSON.parse(value) as unknown;
    if (
      !Array.isArray(parsed) ||
      !parsed.length ||
      !parsed.every((p) => typeof p === "string" && p)
    )
      throw new Error(
        "INVALID_INPUT: GRAFT_HANDOFF_HOOK_COMMAND JSON must be a non-empty string array",
      );
    return parsed as string[];
  }
  return [value];
}

/** Reads optional local hook config from env; returns undefined (no-op) when unset. */
export function loadHandoffHookConfig(
  env: NodeJS.ProcessEnv = process.env,
): HandoffHookConfig | undefined {
  const webhookUrl = validWebhookUrl(env.GRAFT_HANDOFF_HOOK_URL);
  const command = parseCommand(env.GRAFT_HANDOFF_HOOK_COMMAND);
  if (!webhookUrl && !command) return undefined;
  return {
    ...(webhookUrl ? { webhookUrl } : {}),
    ...(command ? { command } : {}),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

function defaultRunCommand(file: string, args: string[], input: string, timeoutMs: number): void {
  const child = execFile(file, args, { timeout: timeoutMs, windowsHide: true }, () => undefined);
  try {
    child.stdin?.end(input);
  } catch {
    // Best-effort notification; never interrupt hand-off lifecycle.
  }
}

export interface HandoffHookDispatcher {
  readonly enabled: boolean;
  emit(input: {
    event: HandoffHookEventName;
    sessionId: string;
    expiresAt?: number;
    reason?: string;
    revision?: number;
  }): void;
}

/** Creates a fire-and-forget local hook dispatcher; off by default unless env is configured. */
export function createHandoffHookDispatcher(
  env: NodeJS.ProcessEnv = process.env,
  deps: HandoffHookDeps = {},
): HandoffHookDispatcher {
  let config: HandoffHookConfig | undefined;
  try {
    config = loadHandoffHookConfig(env);
  } catch {
    config = undefined;
  }
  const now = deps.now ?? (() => new Date());
  const runCommand = deps.runCommand ?? defaultRunCommand;
  return {
    enabled: Boolean(config),
    emit(input) {
      if (!config) return;
      const payload: HandoffHookPayload = {
        event: input.event,
        sessionId: input.sessionId,
        at: now().toISOString(),
        ...(input.expiresAt !== undefined
          ? { expiresAt: new Date(input.expiresAt).toISOString() }
          : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        verificationRequired: true,
        approved: false,
      };
      const body = JSON.stringify(payload);
      if (config.command?.length) {
        const [file, ...args] = config.command;
        if (file) runCommand(file, args, body + "\n", config.timeoutMs);
      }
      if (config.webhookUrl) {
        const url = config.webhookUrl;
        const timeoutMs = config.timeoutMs;
        void resolveWebhook(url, deps.resolve)
          .then((pinned) =>
            (deps.post ?? postPinned)(
              pinned,
              {
                "content-type": "application/json",
                "x-graft-event": input.event,
              },
              body,
              timeoutMs,
            ),
          )
          .catch(() => undefined);
      }
    },
  };
}
