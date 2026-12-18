// Daemon-side relay for the opt-in remote WebAuthn proxy. The remote Chrome extension sends
// create/get/isUvpaa requests; this relay forwards them to connected local Graft clients over
// the Core socket, waits for the first valid response, and returns it to the extension. Timeouts,
// cancellations and disconnects always clear pending entries and notify the other side so a
// WebAuthn ceremony never hangs on either host.
import { randomUUID } from "node:crypto";
import {
  BrowserWebAuthnCancelSchema,
  BrowserWebAuthnRequestSchema,
  BrowserWebAuthnStatusSchema,
  CoreWebAuthnCancelSchema,
  CoreWebAuthnRequestSchema,
  CoreWebAuthnResponseSchema,
  NativeWebAuthnResultSchema,
  type BrowserWebAuthnStatus,
  type CoreWebAuthnCancelReason,
  type CoreWebAuthnResponse,
  type NativeWebAuthnResult,
  type WebAuthnProxyError,
  type WebAuthnProxyOperation,
} from "@graft/protocol";

const OPEN = 1;
export const WEBAUTHN_RELAY_TIMEOUT_MS = 120_000;

/** Minimal socket surface used by the relay; ws.WebSocket satisfies it. */
export interface RelaySocket {
  readyState: number;
  send(data: string): void;
}

export interface WebAuthnRelayOptions {
  timeoutMs?: number;
  generateId?: () => string;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PendingEntry {
  relayId: string;
  extensionSocket: RelaySocket;
  extensionRequestId: string;
  operation: WebAuthnProxyOperation;
  timer: unknown;
}

function sendJson(socket: RelaySocket, frame: unknown): boolean {
  if (socket.readyState !== OPEN) return false;
  try {
    socket.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

export class WebAuthnProxyRelay {
  private readonly clients = new Set<RelaySocket>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly executorStatus = new Map<RelaySocket, BrowserWebAuthnStatus>();
  private readonly timeoutMs: number;
  private readonly generateId: () => string;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(options: WebAuthnRelayOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? WEBAUTHN_RELAY_TIMEOUT_MS;
    this.generateId = options.generateId ?? randomUUID;
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** A local Core client that may receive WebAuthn ceremonies (full-scope clients only). */
  registerClient(socket: RelaySocket): void {
    this.clients.add(socket);
  }

  clientClosed(socket: RelaySocket): void {
    this.clients.delete(socket);
    if (this.openClientCount() > 0) return;
    const entries = [...this.pending.values()];
    for (const entry of entries)
      this.finish(entry, {
        kind: "native.webauthn.result",
        requestId: entry.extensionRequestId,
        ok: false,
        error: { name: "AbortError", message: "The local Graft client disconnected." },
      });
  }

  localClientCount(): number {
    return this.openClientCount();
  }

  /** Capability snapshot inputs for the connected executor sockets. */
  executorEnvironment(executorSockets: readonly RelaySocket[]): {
    executorCount: number;
    webAuthnProxySupported: boolean;
    webAuthnProxyEnabled: boolean;
  } {
    const open = executorSockets.filter((socket) => socket.readyState === OPEN);
    let supported = false;
    let enabled = false;
    for (const socket of open) {
      const status = this.executorStatus.get(socket);
      if (!status) continue;
      if (status.supported !== false) supported = true;
      if (status.enabled && status.attached) enabled = true;
    }
    return {
      executorCount: open.length,
      webAuthnProxySupported: supported,
      webAuthnProxyEnabled: enabled,
    };
  }

  /** Extension -> daemon frames: status, request and cancel. Returns true when handled. */
  handleExecutorFrame(socket: RelaySocket, candidate: unknown): boolean {
    const status = BrowserWebAuthnStatusSchema.safeParse(candidate);
    if (status.success) {
      if (socket.readyState === OPEN) this.executorStatus.set(socket, status.data);
      return true;
    }
    const cancel = BrowserWebAuthnCancelSchema.safeParse(candidate);
    if (cancel.success) {
      const entry = this.findByExtensionRequest(socket, cancel.data.requestId);
      if (entry) {
        this.remove(entry);
        this.broadcastCancel(entry.relayId, "extension-canceled");
      }
      return true;
    }
    const request = BrowserWebAuthnRequestSchema.safeParse(candidate);
    if (!request.success) return false;
    this.startRequest(socket, request.data);
    return true;
  }

  /** Local client -> daemon frame: core.webauthn.response. Returns true when handled. */
  handleClientFrame(socket: RelaySocket, candidate: unknown): boolean {
    const response = CoreWebAuthnResponseSchema.safeParse(candidate);
    if (!response.success) return false;
    if (!this.clients.has(socket)) return true;
    const entry = this.pending.get(response.data.relayId);
    if (!entry) return true;
    this.finish(entry, this.resultFor(entry.operation, response.data, entry.extensionRequestId));
    this.broadcastCancel(entry.relayId, "handled", socket);
    return true;
  }

  executorClosed(socket: RelaySocket): void {
    this.executorStatus.delete(socket);
    const entries = [...this.pending.values()].filter((entry) => entry.extensionSocket === socket);
    for (const entry of entries) {
      this.remove(entry);
      this.broadcastCancel(entry.relayId, "extension-disconnected");
    }
  }

  /** Daemon shutdown: fail every pending ceremony and clear timers. */
  close(): void {
    for (const entry of [...this.pending.values()])
      this.finish(entry, {
        kind: "native.webauthn.result",
        requestId: entry.extensionRequestId,
        ok: false,
        error: { name: "AbortError", message: "The Graft daemon is stopping." },
      });
    this.clients.clear();
    this.executorStatus.clear();
  }

  pendingCount(): number {
    return this.pending.size;
  }

  private startRequest(
    extensionSocket: RelaySocket,
    request: {
      requestId: string;
      operation: WebAuthnProxyOperation;
      requestDetailsJson?: string | undefined;
    },
  ): void {
    if (this.openClientCount() === 0) {
      sendJson(
        extensionSocket,
        NativeWebAuthnResultSchema.parse({
          kind: "native.webauthn.result",
          requestId: request.requestId,
          ok: false,
          error: {
            name: "NotAllowedError",
            message: "No local Graft client is connected to complete the WebAuthn request.",
          },
        }),
      );
      return;
    }
    const relayId = this.generateId();
    const entry: PendingEntry = {
      relayId,
      extensionSocket,
      extensionRequestId: request.requestId,
      operation: request.operation,
      timer: undefined,
    };
    entry.timer = this.setTimer(() => {
      if (!this.pending.has(relayId)) return;
      this.finish(entry, {
        kind: "native.webauthn.result",
        requestId: request.requestId,
        ok: false,
        error: {
          name: "NotAllowedError",
          message: "The WebAuthn request timed out waiting for the local Graft client.",
        },
      });
      this.broadcastCancel(relayId, "timeout");
    }, this.timeoutMs);
    this.pending.set(relayId, entry);
    const frame = CoreWebAuthnRequestSchema.parse({
      kind: "core.webauthn.request",
      relayId,
      operation: request.operation,
      ...(request.requestDetailsJson !== undefined
        ? { requestDetailsJson: request.requestDetailsJson }
        : {}),
    });
    for (const client of [...this.clients]) if (client.readyState === OPEN) sendJson(client, frame);
  }

  private findByExtensionRequest(socket: RelaySocket, requestId: string): PendingEntry | undefined {
    for (const entry of this.pending.values())
      if (entry.extensionSocket === socket && entry.extensionRequestId === requestId) return entry;
    return undefined;
  }

  private resultFor(
    operation: WebAuthnProxyOperation,
    response: CoreWebAuthnResponse,
    requestId: string,
  ): NativeWebAuthnResult {
    const error = response.error;
    if (error) {
      return NativeWebAuthnResultSchema.parse({
        kind: "native.webauthn.result",
        requestId,
        ok: false,
        error,
      });
    }
    if (operation === "isUvpaa") {
      if (typeof response.isUvpaa !== "boolean" || response.responseJson !== undefined)
        return invalidResult(requestId);
      return NativeWebAuthnResultSchema.parse({
        kind: "native.webauthn.result",
        requestId,
        ok: true,
        isUvpaa: response.isUvpaa,
      });
    }
    if (typeof response.responseJson !== "string" || response.isUvpaa !== undefined)
      return invalidResult(requestId);
    return NativeWebAuthnResultSchema.parse({
      kind: "native.webauthn.result",
      requestId,
      ok: true,
      responseJson: response.responseJson,
    });
  }

  private finish(entry: PendingEntry, result: NativeWebAuthnResult): void {
    this.remove(entry);
    sendJson(entry.extensionSocket, result);
  }

  private remove(entry: PendingEntry): void {
    this.pending.delete(entry.relayId);
    this.clearTimer(entry.timer);
  }

  private broadcastCancel(
    relayId: string,
    reason: CoreWebAuthnCancelReason,
    except?: RelaySocket,
  ): void {
    const frame = CoreWebAuthnCancelSchema.parse({
      kind: "core.webauthn.cancel",
      relayId,
      reason,
    });
    for (const client of [...this.clients])
      if (client !== except && client.readyState === OPEN) sendJson(client, frame);
  }

  private openClientCount(): number {
    let count = 0;
    for (const client of this.clients) if (client.readyState === OPEN) count += 1;
    return count;
  }
}

function invalidResult(requestId: string): NativeWebAuthnResult {
  const error: WebAuthnProxyError = {
    name: "NotAllowedError",
    message: "Invalid WebAuthn response from the local Graft client.",
  };
  return NativeWebAuthnResultSchema.parse({
    kind: "native.webauthn.result",
    requestId,
    ok: false,
    error,
  });
}

/** The daemon's live relay; tests construct their own instances instead. */
export const webAuthnRelay = new WebAuthnProxyRelay();
