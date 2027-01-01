import { mkdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  CoreSettingsRequestSchema,
  SUPPORTED_PROTOCOL_VERSION,
  type AgentSettingsUpdate,
  type DaemonSettingsUpdate,
} from "@graft/protocol";
import type { SqliteChangeSetsStore, SqliteEventLog } from "@graft/store";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import { relayAgentSettings } from "./agent-settings.js";
import { readDaemonCarryoverPolicy, writeDaemonCarryoverPolicy } from "./carryover-policy.js";
import { writeDaemonSettingsFile } from "./daemon-settings.js";
import type { ApprovalsServer, ApprovalsViewer } from "./approvals.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import type { CoreApprovalDeps } from "./core-targets.js";
import type { PatchesServer } from "./patches-server.js";
import type { ConnectionsServer } from "./connections-server.js";
import type { RemoteViewServer } from "./remote-view-server.js";
import { REMOTE_REQUEST_ID } from "./remote-session-token.js";

export interface CoreRouteExtras {
  hostName?: string;
  approvals?: CoreApprovalDeps;
  unifiedHandoff?: import("./unified-handoff.js").UnifiedHandoffService;
  remoteRevoke?: import("./remote-revocation.js").RemoteRevokeTarget | undefined;
  pairing?: import("./pairing-core.js").PairingCoreDeps | undefined;
}

export function approvalCoreDeps(input: {
  browser: BrowserControlService;
  waiting: AttentionRuntime;
  directory: string;
  hostName: string;
  viewer?: ApprovalsViewer | undefined;
  remoteView?: RemoteViewServer | undefined;
  approvalsUrl?: string | undefined;
}): CoreApprovalDeps {
  const { browser, waiting, directory, hostName, viewer, remoteView } = input;
  return {
    waiting,
    directory,
    hostName,
    ...(viewer ? { viewer } : {}),
    ...(input.approvalsUrl ? { approvalsUrl: input.approvalsUrl } : {}),
    focus: (entry) => {
      const socket = browser.executorSocket(entry.clientInstanceId);
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({ kind: "browser.code.handoff-focus", tabId: entry.tabId }));
      return true;
    },
    ...(remoteView
      ? {
          releaseLease: (requestId: string, options?: { reconciled?: "human-confirmed" }) =>
            remoteView.hub.releaseLeaseForRequest(requestId, options),
        }
      : {}),
  };
}

export function coreTransportLinks(
  approvals: ApprovalsServer | undefined,
  patches: PatchesServer | undefined,
  remote: { endpoint: string; host: string; port: number } | undefined,
  remoteView: RemoteViewServer | undefined,
  connections?: ConnectionsServer | undefined,
): Pick<
  import("./core-transport.js").CoreTransport,
  "approvalsUrl" | "patchesUrl" | "connectionsUrl" | "remote" | "remoteViewUrl"
> {
  return {
    ...(approvals ? { approvalsUrl: approvals.url } : {}),
    ...(patches ? { patchesUrl: patches.url } : {}),
    ...(connections ? { connectionsUrl: connections.url } : {}),
    ...(remote
      ? { remote: { endpoint: remote.endpoint, host: remote.host, port: remote.port } }
      : {}),
    ...(remoteView ? { remoteViewUrl: remoteView.url } : {}),
  };
}

/** SQLite upkeep every 6 h: checkpoint, optimize, prune, vacuum when a quarter is free. */
export function startSqliteHygiene(
  events: SqliteEventLog,
  changeSets: SqliteChangeSetsStore,
): ReturnType<typeof setInterval> {
  const timer = setInterval(
    () => {
      events.maintain();
      changeSets.maintain();
    },
    6 * 60 * 60 * 1000,
  );
  timer.unref();
  return timer;
}

/** One-tap viewer links for attention requests when the remote-view server is mounted. */
export function approvalsViewerFor(
  remoteView: RemoteViewServer | undefined,
): ApprovalsViewer | undefined {
  if (!remoteView) return undefined;
  return {
    viewerUrlFor: (entry) =>
      REMOTE_REQUEST_ID.test(entry.id)
        ? `${remoteView.origin}/remote-view/requests/${entry.id}`
        : undefined,
  };
}

export function appendCoreEvent(events: SqliteEventLog, kind: string, body: unknown): void {
  try {
    events.append(kind, body);
  } catch {
    // A fenced (replaced) daemon stops logging; its work is ending anyway.
  }
}

export async function writeCoreConnection(
  path: string,
  token: string,
  port: number,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(
    path + ".tmp",
    JSON.stringify({
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      endpoint: `ws://127.0.0.1:${port}/core/v1`,
      token,
      pid: process.pid,
    }),
    { mode: 0o600 },
  );
  await rename(path + ".tmp", path);
}

/** `graft settings`: read or change the agent settings in every connected Chrome plus daemon settings. */
export function handleSettings(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  directory: string,
): boolean {
  const request = CoreSettingsRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId, set, daemon } = request.data;
  void finishSettings(socket, requestId, set, daemon, browser, directory).catch(
    (error: unknown) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          kind: "core.settings.result",
          requestId,
          browsers: [],
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  );
  return true;
}

async function finishSettings(
  socket: WebSocket,
  requestId: string,
  set: AgentSettingsUpdate | undefined,
  daemon: DaemonSettingsUpdate | undefined,
  browser: BrowserControlService,
  directory: string,
): Promise<void> {
  if (daemon?.domainPaceMs !== undefined) {
    const applied = browser.setDomainPaceMs(daemon.domainPaceMs);
    await writeDaemonSettingsFile(directory, { domainPaceMs: applied });
  }
  if (daemon?.carryoverPolicy !== undefined || daemon?.carryoverExcludeSites !== undefined) {
    await writeDaemonCarryoverPolicy(directory, {
      ...(daemon.carryoverPolicy !== undefined ? { policy: daemon.carryoverPolicy } : {}),
      ...(daemon.carryoverExcludeSites !== undefined
        ? { excludedSites: daemon.carryoverExcludeSites }
        : {}),
    });
  }
  const [browsers, policy] = await Promise.all([
    relayAgentSettings(browser.executorSockets(), set),
    readDaemonCarryoverPolicy(directory),
  ]);
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify({
      kind: "core.settings.result",
      requestId,
      browsers,
      daemon: {
        carryoverPolicy: policy.policy,
        carryoverExcludeSites: policy.excludedSites,
        domainPaceMs: browser.domainPaceMs(),
      },
    }),
  );
}
