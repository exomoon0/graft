import { readFile } from "node:fs/promises";
import type { WebSocket } from "ws";
import { fileURLToPath } from "node:url";
import {
  BrowserExecutorHeartbeatReplySchema,
  EXTENSION_BUILD_MISMATCH_MESSAGE,
  extensionBuildMismatch,
  extensionBuildMismatchMessage,
} from "@graft/protocol";

export { EXTENSION_BUILD_MISMATCH_MESSAGE, extensionBuildMismatch, extensionBuildMismatchMessage };

// The build-info.json written next to the built extension. Every heartbeat acknowledgement
// carries it; an extension built from different revisions reloads itself. Reading on each ack
// also catches a newer build that lands while Chrome stays open.

const installed = fileURLToPath(
  new URL("../../chrome-extension/native-dist/build-info.json", import.meta.url),
);

export async function installedExtensionBuild(): Promise<string | undefined> {
  try {
    return (await readFile(process.env.GRAFT_EXTENSION_BUILD_INFO ?? installed, "utf8")).trim();
  } catch {
    return undefined;
  }
}

// What each connected extension last reported by heartbeat, keyed by its socket (weakly, so a
// disconnect forgets it). An undefined value is noted explicitly: the extension predates the
// build field, so the daemon answers its heartbeats in kind and never asks it to reload.
const reportedBySocket = new WeakMap<object, string | undefined>();

export function noteReportedExtensionBuild(socket: object, build: string | undefined): void {
  reportedBySocket.set(socket, build);
}

/** Its reported build string, null when it reports none, or undefined when it has not reported yet. */
export function reportedExtensionBuild(socket: object): string | null | undefined {
  return reportedBySocket.has(socket) ? (reportedBySocket.get(socket) ?? null) : undefined;
}

// --- Gating daemon -> extension pushes that only newer extensions understand -------------------
// A frame kind added by a daemon upgrade (e.g. `graft.trigger.sync`, #208) is fatal to an older
// loaded extension: its message handler closes the link with 4003 "Unsupported daemon response".
// So a new-kind push may only go to a socket that (a) negotiated the matching capability in its
// inventory and (b) reports the build the daemon was installed alongside. Anything else gets the
// heartbeat-ack `reload:true` frame the extension already knows (it reloads itself and reconnects
// current), or is held when nothing is known yet — never the unknown frame itself.
export const TRIGGER_SYNC_CAPABILITY = "trigger-sync-v1";

export type ExtensionPushDecision = "send" | "reload" | "hold";

/**
 * Whether a new-kind daemon push may go to one extension socket. `reported` is its last heartbeat
 * build (undefined = not yet reported, null = reported none), `installed` the build-info beside
 * the daemon, `capable` its inventory capability (undefined = inventory not applied yet).
 */
export function extensionPushDecision(
  reported: string | null | undefined,
  installed: string | undefined,
  capable: boolean | undefined,
): ExtensionPushDecision {
  if (capable === undefined) return "hold";
  if (!capable) return installed ? "reload" : "hold";
  // Capable: the handler exists. A known build mismatch (including "reports no build") still
  // reloads first; not-yet-reported is fine because the capability itself proves the handler.
  if (installed && reported !== undefined && reported !== installed) return "reload";
  return "send";
}

const capableBySocket = new WeakMap<object, boolean>();
const identityBySocket = new WeakMap<object, { clientInstanceId: string; browserRunId: string }>();

export function noteTriggerSyncCapability(socket: object, capable: boolean): void {
  capableBySocket.set(socket, capable);
}

/** Its negotiated trigger-sync capability, or undefined when its inventory has not been noted. */
export function triggerSyncCapable(socket: object): boolean | undefined {
  return capableBySocket.get(socket);
}

export function noteExecutorIdentity(
  socket: object,
  clientInstanceId: string,
  browserRunId: string,
): void {
  identityBySocket.set(socket, { clientInstanceId, browserRunId });
}

/**
 * The heartbeat-ack reload frame for one socket (the shape every extension build's self-reload
 * already listens for), or undefined when the socket's identity was never noted.
 */
export function heartbeatReloadFrameFor(
  socket: object,
): ReturnType<typeof BrowserExecutorHeartbeatReplySchema.parse> | undefined {
  const identity = identityBySocket.get(socket);
  if (!identity) return undefined;
  return BrowserExecutorHeartbeatReplySchema.parse({
    kind: "browser.executor.heartbeat.ack",
    clientInstanceId: identity.clientInstanceId,
    browserRunId: identity.browserRunId,
    reload: true,
  });
}

/** The mismatch line for any connected executor (or one whose 4003 close marked it). */
export async function executorBuildMismatchMessage(
  executors: ReadonlyMap<string, WebSocket>,
  mismatched: ReadonlySet<string>,
): Promise<string | undefined> {
  const installed = await installedExtensionBuild();
  if (!installed) return undefined;
  for (const [id, socket] of executors) {
    if (mismatched.has(id)) return EXTENSION_BUILD_MISMATCH_MESSAGE;
    if (extensionBuildMismatch(reportedExtensionBuild(socket), installed))
      return EXTENSION_BUILD_MISMATCH_MESSAGE;
  }
  return undefined;
}

/** True when an executor closed with the legacy 4003 mismatch/unsupported-response reason. */
export function executorClosedAsBuildMismatch(code: number, reason: unknown): boolean {
  if (code !== 4003) return false;
  return /Unsupported daemon response|Invalid heartbeat acknowledgement|Extension build mismatch/i.test(
    String(reason ?? ""),
  );
}
