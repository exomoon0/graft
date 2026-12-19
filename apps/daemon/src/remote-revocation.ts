// Server-side revocation of a remote pairing's device credential: one `core.remote.revoke`
// request marks the remote listener's tokens revoked (persisted in the data dir, so a restart
// keeps refusing them), terminates every in-flight remote connection, and denies the old
// credential on reconnect. Nothing here handles local forgetting — that is the CLI's side.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WebSocket } from "ws";
import { CoreRemoteRevokeRequestSchema } from "@graft/protocol";
import type { CoreRouteExtras } from "./core-support.js";

const REVOCATIONS_FILE = "remote-token-revocations.json";

export interface RemoteRevocation {
  digest(token: string): string;
  isRevoked(token: string): boolean;
}

/** The revocation state the remote listener checks on every upgrade and request. */
export function loadRemoteRevocations(directory: string): Set<string> {
  const digests = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, REVOCATIONS_FILE), "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { tokens?: unknown }).tokens)
    )
      for (const item of (parsed as { tokens: unknown[] }).tokens)
        if (typeof item === "string" && item) digests.add(item);
  } catch {
    // A missing or corrupt file reads as no revocations.
  }
  return digests;
}

function persistRemoteRevocations(directory: string, digests: ReadonlySet<string>): boolean {
  try {
    const path = join(directory, REVOCATIONS_FILE);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, tokens: [...digests] }, null, 2), {
      mode: 0o600,
    });
    renameSync(temporary, path);
    return true;
  } catch {
    // Without persistence the revocation still holds in this process, but not after restart.
    return false;
  }
}

export function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The extras hook the remote listener installs; absent when no remote listener is running. */
export interface RemoteRevokeTarget {
  revoke(requester?: WebSocket): { connectionsClosed: number; persisted: boolean };
}

export function remoteRevokeTarget(input: {
  directory: string;
  tokens: readonly string[];
  revoked: Set<string>;
  terminate(except?: WebSocket): number;
}): RemoteRevokeTarget {
  return {
    revoke: (requester) => {
      for (const token of input.tokens) input.revoked.add(tokenDigest(token));
      const persisted = persistRemoteRevocations(input.directory, input.revoked);
      const connectionsClosed = input.terminate(requester);
      return { connectionsClosed, persisted };
    },
  };
}

/** Handles one `core.remote.revoke` request over an authenticated (full-scope) Core socket. */
export function handleCoreRemoteRevoke(
  socket: WebSocket,
  candidate: unknown,
  extras: CoreRouteExtras,
): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const raw = candidate as { kind?: unknown; requestId?: unknown };
  if (raw.kind !== "core.remote.revoke") return false;
  const requestId = typeof raw.requestId === "string" ? raw.requestId : "";
  const parsed = CoreRemoteRevokeRequestSchema.safeParse(candidate);
  const reply = (body: Record<string, unknown>) => {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify(body), () => undefined);
  };
  if (!parsed.success) {
    reply({
      kind: "core.remote.revoke.result",
      requestId,
      ok: false,
      error: "INVALID_INPUT: core.remote.revoke takes no arguments",
    });
    return true;
  }
  const target = extras.remoteRevoke;
  if (!target) {
    reply({
      kind: "core.remote.revoke.result",
      requestId: parsed.data.requestId,
      ok: false,
      error: "UNSUPPORTED: this daemon has no remote listener to revoke",
    });
    return true;
  }
  const { connectionsClosed, persisted } = target.revoke(socket);
  const warning = persisted
    ? ""
    : " (warning: the revocation could not be persisted; restart the daemon with a new token)";
  const body = JSON.stringify({
    kind: "core.remote.revoke.result",
    requestId: parsed.data.requestId,
    ok: true,
    revoked: true,
    connectionsClosed,
    ...(warning ? { error: warning.trim() } : {}),
  });
  if (socket.readyState !== socket.OPEN) return true;
  socket.send(body, () => {
    if (socket.readyState === socket.OPEN) socket.close(1008, "REMOTE_PAIRING_REVOKED");
  });
  return true;
}
