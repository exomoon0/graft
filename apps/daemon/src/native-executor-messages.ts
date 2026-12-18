import { approvalsUrl } from "./approvals-url.js";
import {
  BrowserExecutorHeartbeatReplySchema,
  BrowserExecutorHeartbeatSchema,
  BrowserInventoryDeltaMessageSchema,
  BrowserInventoryFullSchema,
  BrowserInventoryReplySchema,
  type BrowserInventoryFull,
  PageGrantIssueRequestSchema,
  PageGrantIssueResponseSchema,
  SUPPORTED_PROTOCOL_VERSION,
  type PageGrantIssueRequest,
} from "@graft/protocol";
import { WebSocket, type RawData } from "ws";
import { BrowserInventoryRegistry } from "./browser-inventory-registry.js";
import { GrantAuthority, type GrantContext } from "./grant-authority.js";
import { BrowserControlService } from "./browser-control-service.js";
import { handleCompanionMessage } from "./companion-requests.js";
import { handleAgentSettingsReply } from "./agent-settings.js";
import { handleFilmReply } from "./film-relay.js";
import { handleBlockedSitesReply } from "./core-blocked-sites.js";
import { webAuthnRelay } from "./webauthn-proxy-relay.js";
import {
  installedExtensionBuild,
  noteExecutorIdentity,
  noteReportedExtensionBuild,
  noteTriggerSyncCapability,
  TRIGGER_SYNC_CAPABILITY,
} from "./extension-build.js";

export function attachNativeExecutor(
  socket: WebSocket,
  executor: GrantContext,
  endpoint: string,
  grants: GrantAuthority,
  inventories: BrowserInventoryRegistry,
  browserControl: BrowserControlService,
): void {
  process.stderr.write(
    `[graft-native] executor authenticated: instance=${executor.clientInstanceId} run=${executor.browserRunId}\n`,
  );
  socket.once("close", (code, reason) => {
    webAuthnRelay.executorClosed(socket);
    process.stderr.write(
      `[graft-native] executor link closed: code=${code} reason=${String(reason)}\n`,
    );
  });
  const state = { inventoryReady: false };
  socket.on("message", (data: RawData, binary: boolean) => {
    const candidate = parseJson(data, binary);
    if (candidate === undefined) return socket.close(1008, "Invalid executor message");
    if (routeExecutorFrame(socket, candidate, executor, inventories, state, browserControl)) return;
    // An extension from before the slim-down still sends removed core.* messages (its first
    // core.attention.watch lands before any heartbeat). Closing 1008 here would kill the link
    // before the reload flow could ever fire, stranding the old extension on a manual Reload
    // click in chrome://extensions. Answer in the heartbeat-ack shape with reload:true instead:
    // the old extension reloads itself and reconnects as the current build. Anything that is
    // not a legacy core.* message keeps the hard close below.
    const legacyReload = legacyCoreReloadReply(candidate, executor);
    if (legacyReload) {
      socket.send(JSON.stringify(legacyReload));
      return;
    }
    // Page grants authenticate older UI pages independently of browser inventory. In the slim
    // extension nothing asks for one; a chat scope is always refused (there are no chats).
    const request = PageGrantIssueRequestSchema.safeParse(candidate);
    if (!request.success) return socket.close(1008, "Unsupported executor message");
    void issuePageGrant(socket, request.data, executor, endpoint, grants);
  });
}

/**
 * The known executor frames in priority order; true when one of them consumed the message.
 * Kept as its own function so the socket handler above stays a simple read-then-route.
 */
function routeExecutorFrame(
  socket: WebSocket,
  candidate: unknown,
  executor: GrantContext,
  inventories: BrowserInventoryRegistry,
  state: { inventoryReady: boolean },
  browserControl: BrowserControlService,
): boolean {
  if (webAuthnRelay.handleExecutorFrame(socket, candidate)) return true;
  if (handleExecutorHeartbeat(candidate, socket, executor)) return true;
  if (handleInventory(socket, candidate, executor, inventories, state, browserControl)) return true;
  if (browserControl.handleExecutorResult(candidate, socket)) return true;
  if (handleRelayReply(candidate)) return true;
  if (handleBlockedSitesReply(candidate)) return true;
  if (handleCompanionMessage(socket, candidate)) return true;
  if (browserControl.handleHealthReply(candidate)) return true;
  return handlePopupApprovalsRequest(socket, candidate);
}

/**
 * The reload reply for a legacy `core.*` executor message (removed in the slim-down, still sent
 * by an older loaded extension), or null when `candidate` is not one. The reply rides the
 * heartbeat-ack shape the extension's self-reload already listens for; it carries no build, so
 * a strict older ack parser sees only the reload it already knows.
 */
export function legacyCoreReloadReply(
  candidate: unknown,
  executor: GrantContext,
): ReturnType<typeof BrowserExecutorHeartbeatReplySchema.parse> | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const kind = (candidate as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !kind.startsWith("core.")) return null;
  return BrowserExecutorHeartbeatReplySchema.parse({
    kind: "browser.executor.heartbeat.ack",
    clientInstanceId: executor.clientInstanceId,
    browserRunId: executor.browserRunId,
    reload: true,
  });
}

/** The toolbar popup asks for the approvals inbox link (its token never leaves loopback). */
function handlePopupApprovalsRequest(socket: WebSocket, candidate: unknown): boolean {
  const request = candidate as { kind?: unknown; requestId?: unknown } | null;
  if (request?.kind !== "graft.popup.approvals" || typeof request.requestId !== "string")
    return false;
  socket.send(
    JSON.stringify({
      kind: "graft.popup.approvals.result",
      requestId: request.requestId,
      url: approvalsUrl() ?? null,
    }),
  );
  return true;
}

function handleExecutorHeartbeat(
  candidate: unknown,
  socket: WebSocket,
  executor: GrantContext,
): boolean {
  const heartbeat = BrowserExecutorHeartbeatSchema.safeParse(candidate);
  if (!heartbeat.success) return false;
  if (
    heartbeat.data.clientInstanceId !== executor.clientInstanceId ||
    heartbeat.data.browserRunId !== executor.browserRunId
  ) {
    socket.close(1008, "Invalid executor heartbeat identity");
    return true;
  }
  // Remember what this extension reported (or that it reported no build at all): health exposes
  // it so `graft update` can tell a worker that reloads itself from one that never will.
  noteReportedExtensionBuild(socket, heartbeat.data.build);
  void installedExtensionBuild().then((build) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // An extension from before this handshake has no build field and a strict ack parser:
    // sending the new fields would break its link. Only answer in kind once it speaks build.
    const speaksBuild = heartbeat.data.build !== undefined;
    const stale = Boolean(speaksBuild && build && build !== heartbeat.data.build);
    socket.send(
      JSON.stringify(
        BrowserExecutorHeartbeatReplySchema.parse({
          kind: "browser.executor.heartbeat.ack",
          clientInstanceId: executor.clientInstanceId,
          browserRunId: executor.browserRunId,
          ...(speaksBuild && build ? { build } : {}),
          ...(stale ? { reload: true } : {}),
        }),
      ),
    );
  });
  return true;
}

function handleInventory(
  socket: WebSocket,
  candidate: unknown,
  executor: GrantContext,
  inventories: BrowserInventoryRegistry,
  state: { inventoryReady: boolean },
  browserControl: BrowserControlService,
): boolean {
  const full = BrowserInventoryFullSchema.safeParse(candidate);
  if (full.success)
    return applyFullInventory(socket, full.data, executor, inventories, state, browserControl);
  const delta = BrowserInventoryDeltaMessageSchema.safeParse(candidate);
  if (!delta.success) return false;
  return applyInventoryDelta(socket, delta.data, executor, inventories, state);
}

/** What a full inventory does to the socket. A duplicate of the same run is acknowledged, not closed. */
export function fullInventoryAction(
  sameIdentity: boolean,
  applied: BrowserInventoryFull | "duplicate" | undefined,
): "reject" | "duplicate" | "apply" {
  if (!sameIdentity || applied === undefined) return "reject";
  return applied === "duplicate" ? "duplicate" : "apply";
}

/**
 * Whether a full inventory (re)binds the executor. A newer snapshot from the socket already bound
 * is an in-place resync: rebinding it would re-run startup tidying and stack close handlers.
 */
export function shouldConnect(
  action: "duplicate" | "apply",
  current: unknown,
  socket: unknown,
): boolean {
  if (!current) return true;
  return action === "apply" && current !== socket;
}

function applyFullInventory(
  socket: WebSocket,
  inventory: ReturnType<typeof BrowserInventoryFullSchema.parse>,
  executor: GrantContext,
  inventories: BrowserInventoryRegistry,
  state: { inventoryReady: boolean },
  browserControl: BrowserControlService,
): true {
  const sameIdentity =
    inventory.clientInstanceId === executor.clientInstanceId &&
    inventory.browserRunId === executor.browserRunId;
  const applied = sameIdentity ? inventories.applyFull(inventory) : undefined;
  const action = fullInventoryAction(sameIdentity, applied);
  if (action === "reject") socket.close(1008, "Invalid or stale browser inventory");
  else {
    state.inventoryReady = true;
    // A duplicate from this socket is the browser we already have. A duplicate from an older
    // socket must not replace the live one. A newer snapshot always connects.
    // Note what this socket can take BEFORE any connect hook pushes a new-kind frame to it:
    // the gated trigger sync must never reach an extension built before that frame existed.
    noteExecutorIdentity(socket, inventory.clientInstanceId, inventory.browserRunId);
    noteTriggerSyncCapability(
      socket,
      inventory.capabilities?.includes(TRIGGER_SYNC_CAPABILITY) ?? false,
    );
    const current = browserControl.executorSocket(executor.clientInstanceId);
    if (shouldConnect(action, current, socket))
      browserControl.connectExecutor(
        executor.clientInstanceId,
        socket,
        inventory.capabilities?.includes("site-scripts"),
        inventory.capabilities?.includes("browser-actions-v2"),
        inventory.capabilities?.includes("browser-runtime-v4"),
        inventory.capabilities?.includes("browser-code-v1"),
      );
    socket.send(
      JSON.stringify(
        BrowserInventoryReplySchema.parse({
          kind: "browser.inventory.applied",
          generation: inventory.generation,
          lastSequence: 0,
        }),
      ),
    );
  }
  return true;
}

function applyInventoryDelta(
  socket: WebSocket,
  delta: ReturnType<typeof BrowserInventoryDeltaMessageSchema.parse>,
  executor: GrantContext,
  inventories: BrowserInventoryRegistry,
  state: { inventoryReady: boolean },
): true {
  if (
    !state.inventoryReady ||
    delta.clientInstanceId !== executor.clientInstanceId ||
    delta.browserRunId !== executor.browserRunId
  ) {
    socket.close(1008, "Invalid browser inventory identity");
    return true;
  }
  const result = inventories.applyDelta(delta);
  if (!result) socket.close(1008, "Invalid browser inventory delta");
  else
    socket.send(
      JSON.stringify(
        BrowserInventoryReplySchema.parse(
          result.applied
            ? {
                kind: "browser.inventory.applied",
                generation: delta.generation,
                lastSequence: delta.sequence,
              }
            : {
                kind: "browser.inventory.resync",
                generation: delta.generation,
                expectedSequence: result.expectedSequence,
              },
        ),
      ),
    );
  return true;
}

function issuePageGrant(
  socket: WebSocket,
  request: PageGrantIssueRequest,
  executor: GrantContext,
  endpoint: string,
  grants: GrantAuthority,
): void {
  if (request.scope.kind === "chat")
    return sendGrantFailure(socket, request.requestId, "INVALID_SCOPE");
  const issued = grants.issuePage(executor, request.pageInstanceId, request.scope);
  if (!issued) return sendGrantFailure(socket, request.requestId, "DAEMON_OFFLINE");
  const response = PageGrantIssueResponseSchema.parse({
    kind: "grant.page.result",
    requestId: request.requestId,
    ok: true,
    pageInstanceId: request.pageInstanceId,
    scope: request.scope,
    connectionGrant: issued.token,
    expiresAt: issued.expiresAt,
    endpoint,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    clientInstanceId: executor.clientInstanceId,
    browserRunId: executor.browserRunId,
  });
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response));
}

function sendGrantFailure(
  socket: WebSocket,
  requestId: string,
  code: "INVALID_SCOPE" | "DAEMON_OFFLINE",
): void {
  const response = PageGrantIssueResponseSchema.parse({
    kind: "grant.page.result",
    requestId,
    ok: false,
    code,
  });
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response));
}

function parseJson(data: RawData, binary: boolean): unknown {
  if (binary) return undefined;
  try {
    return JSON.parse(data.toString()) as unknown;
  } catch {
    return undefined;
  }
}

/** Replies to requests Core relayed to the extension for a local client (settings, beat bus). */
function handleRelayReply(candidate: unknown): boolean {
  return handleAgentSettingsReply(candidate) || handleFilmReply(candidate);
}
