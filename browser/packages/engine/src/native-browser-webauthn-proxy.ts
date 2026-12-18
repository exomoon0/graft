// Opt-in remote WebAuthn / passkey proxy around Chrome's chrome.webAuthenticationProxy API
// (Chrome 115+, MV3, permission "webAuthenticationProxy"). The extension only attaches while the
// user opted in AND the executor socket is connected; requests are relayed over the executor
// socket to the daemon and a local Graft client, which completes the ceremony on the local device.
// Nothing here reads or stores credentials: the page's own WebAuthn options/response travel as
// bounded JSON strings, and cancellation/disconnects clear pending requests so the page never hangs.
import {
  NativeWebAuthnResultSchema,
  WEBAUTHN_PROXY_CAPABILITY,
  type BrowserWebAuthnCancel,
  type BrowserWebAuthnRequest,
  type BrowserWebAuthnStatus,
  type NativeWebAuthnResult,
  type WebAuthnProxyError,
  type WebAuthnProxyOperation,
} from "@browserkit/protocol";

export const WEBAUTHN_PROXY_KEY = "graftWebAuthenticationProxy";
export { WEBAUTHN_PROXY_CAPABILITY };

export interface WebAuthnProxyEvent<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
  removeListener(callback: T): void;
}

export interface WebAuthnCreateRequestInfo {
  requestId: number;
  requestDetailsJson: string;
}
export interface WebAuthnGetRequestInfo {
  requestId: number;
  requestDetailsJson: string;
}
export interface WebAuthnIsUvpaaRequestInfo {
  requestId: number;
}
export interface WebAuthnResponseDetails {
  requestId: number;
  responseJson?: string;
  error?: WebAuthnProxyError;
}
export interface WebAuthnIsUvpaaResponseDetails {
  requestId: number;
  isUvpaa: boolean;
}

/** The subset of chrome.webAuthenticationProxy the relay uses; injectable for tests. */
export interface WebAuthnProxyPort {
  attach(): Promise<unknown>;
  detach(): Promise<unknown>;
  completeCreateRequest(details: WebAuthnResponseDetails): Promise<void>;
  completeGetRequest(details: WebAuthnResponseDetails): Promise<void>;
  completeIsUvpaaRequest(details: WebAuthnIsUvpaaResponseDetails): Promise<void>;
  onCreateRequest: WebAuthnProxyEvent<(info: WebAuthnCreateRequestInfo) => void>;
  onGetRequest: WebAuthnProxyEvent<(info: WebAuthnGetRequestInfo) => void>;
  onIsUvpaaRequest: WebAuthnProxyEvent<(info: WebAuthnIsUvpaaRequestInfo) => void>;
  onRequestCanceled: WebAuthnProxyEvent<(requestId: number) => void>;
}

export type WebAuthnProxyFrame =
  | BrowserWebAuthnRequest
  | BrowserWebAuthnCancel
  | BrowserWebAuthnStatus;
export type WebAuthnProxySender = (frame: WebAuthnProxyFrame) => boolean;

export interface WebAuthnProxyStatus {
  supported: boolean;
  enabled: boolean;
  attached: boolean;
  pending: number;
  error?: string;
}

export interface WebAuthnProxyOptions {
  /** Injectable API; undefined reads chrome.webAuthenticationProxy, null means unavailable. */
  api?: WebAuthnProxyPort | null;
  send?: WebAuthnProxySender;
  generateId?: () => string;
  /** Extension-side safety timeout if the daemon never answers (the daemon also times out). */
  timeoutMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PendingRequest {
  requestId: string;
  proxyRequestId: number;
  operation: WebAuthnProxyOperation;
  timer?: unknown;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/** Chrome's WebAuthn proxy API if this build has it and the permission is granted. */
export function webAuthenticationProxyApi(): WebAuthnProxyPort | undefined {
  if (typeof chrome === "undefined") return undefined;
  const candidate = (chrome as unknown as { webAuthenticationProxy?: unknown })
    .webAuthenticationProxy;
  return candidate && typeof candidate === "object" ? (candidate as WebAuthnProxyPort) : undefined;
}

export function webAuthenticationProxySupported(): boolean {
  return webAuthenticationProxyApi() !== undefined;
}

/** Whether the user opted in (storage key, off unless explicitly true). */
export async function webAuthnProxyOptIn(): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return false;
  const stored = (await chrome.storage.local.get(WEBAUTHN_PROXY_KEY).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return stored[WEBAUTHN_PROXY_KEY] === true;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns attach/detach, pending requests and result completion. Safe to construct in a test or
 * before chrome exists: nothing touches chrome until enable/connect is called.
 */
export class WebAuthnProxyManager {
  private readonly explicitApi: WebAuthnProxyPort | null | undefined;
  private readonly generateId: () => string;
  private readonly timeoutMs: number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly pendingByRequestId = new Map<string, PendingRequest>();
  private readonly pendingByProxyId = new Map<number, PendingRequest>();
  private send: WebAuthnProxySender | undefined;
  private enabled = false;
  private attached = false;
  private attaching: Promise<void> | undefined;
  private lastError: string | undefined;
  private listenersInstalled = false;

  constructor(options: WebAuthnProxyOptions = {}) {
    this.explicitApi = options.api;
    this.send = options.send;
    this.generateId =
      options.generateId ??
      (() =>
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : "00000000-0000-4000-8000-" + Date.now().toString(16).padStart(12, "0").slice(-12));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.setTimer = options.setTimer ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Resolved each time so granting the optional permission is picked up without a reload. */
  private get api(): WebAuthnProxyPort | undefined {
    if (this.explicitApi !== undefined) return this.explicitApi ?? undefined;
    return webAuthenticationProxyApi();
  }

  status(): WebAuthnProxyStatus {
    return {
      supported: this.api !== undefined,
      enabled: this.enabled,
      attached: this.attached,
      pending: this.pendingByRequestId.size,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /** The executor socket connected (or reconnected): remember how to send and attach if opted in. */
  async connect(send: WebAuthnProxySender): Promise<void> {
    this.send = send;
    this.publishStatus();
    if (this.enabled) await this.attachIfEnabled();
  }

  /** The executor socket dropped: detach and fail pending requests so pages do not hang. */
  disconnect(): void {
    this.send = undefined;
    if (this.attached && this.api)
      void Promise.resolve()
        .then(() => this.api?.detach())
        .catch(() => undefined);
    this.attached = false;
    this.attaching = undefined;
    this.failPending("AbortError", "Graft link disconnected");
  }

  /** Opt in/out at runtime. Enabling attaches only when the API exists and a socket is connected. */
  async setEnabled(enabled: boolean, send?: WebAuthnProxySender): Promise<WebAuthnProxyStatus> {
    if (send) this.send = send;
    if (enabled === this.enabled) {
      if (this.enabled) await this.attachIfEnabled();
      return this.status();
    }
    this.enabled = enabled;
    if (enabled) {
      this.installListeners();
      await this.attachIfEnabled();
    } else {
      this.removeListeners();
      if (this.attached && this.api)
        await Promise.resolve()
          .then(() => this.api?.detach())
          .catch(() => undefined);
      this.attached = false;
      this.failPending("AbortError", "WebAuthn proxy disabled");
    }
    this.publishStatus();
    return this.status();
  }

  /** Handles a daemon result frame. Returns true when the frame belongs to this module. */
  handleResult(candidate: unknown): boolean {
    const parsed = NativeWebAuthnResultSchema.safeParse(candidate);
    if (!parsed.success) return false;
    const result = parsed.data;
    const pending = this.pendingByRequestId.get(result.requestId);
    if (!pending) return true;
    this.takePending(pending);
    void this.complete(pending, result);
    return true;
  }

  private async attachIfEnabled(): Promise<void> {
    if (!this.enabled || !this.api || !this.send || this.attached) return;
    this.installListeners();
    if (this.attaching) return this.attaching;
    const api = this.api;
    this.attaching = Promise.resolve()
      .then(() => api.attach())
      .then((reply) => {
        const failure = typeof reply === "string" && reply ? reply : undefined;
        if (failure) {
          this.attached = false;
          this.lastError = failure.slice(0, 500);
        } else {
          this.attached = true;
          this.lastError = undefined;
        }
      })
      .catch((error: unknown) => {
        this.attached = false;
        this.lastError = errorText(error).slice(0, 500);
      })
      .finally(() => {
        this.attaching = undefined;
        this.publishStatus();
      });
    return this.attaching;
  }

  private installListeners(): void {
    const api = this.api;
    if (this.listenersInstalled || !api) return;
    this.listenersInstalled = true;
    api.onCreateRequest.addListener(this.onCreate);
    api.onGetRequest.addListener(this.onGet);
    api.onIsUvpaaRequest.addListener(this.onIsUvpaa);
    api.onRequestCanceled.addListener(this.onCanceled);
  }

  private removeListeners(): void {
    const api = this.api;
    if (!this.listenersInstalled || !api) return;
    this.listenersInstalled = false;
    api.onCreateRequest.removeListener(this.onCreate);
    api.onGetRequest.removeListener(this.onGet);
    api.onIsUvpaaRequest.removeListener(this.onIsUvpaa);
    api.onRequestCanceled.removeListener(this.onCanceled);
  }

  private readonly onCreate = (info: WebAuthnCreateRequestInfo): void => {
    this.forward("create", info.requestId, info.requestDetailsJson);
  };

  private readonly onGet = (info: WebAuthnGetRequestInfo): void => {
    this.forward("get", info.requestId, info.requestDetailsJson);
  };

  private readonly onIsUvpaa = (info: WebAuthnIsUvpaaRequestInfo): void => {
    this.forward("isUvpaa", info.requestId, undefined);
  };

  private readonly onCanceled = (proxyRequestId: number): void => {
    const pending = this.pendingByProxyId.get(proxyRequestId);
    if (!pending) return;
    this.takePending(pending);
    this.sendFrame({ kind: "browser.webauthn.cancel", requestId: pending.requestId });
  };

  private forward(
    operation: WebAuthnProxyOperation,
    proxyRequestId: number,
    requestDetailsJson: string | undefined,
  ): void {
    if (!this.enabled || !this.attached || !this.api) {
      void this.completeError(operation, proxyRequestId, {
        name: "NotAllowedError",
        message: "The Graft WebAuthn proxy is not enabled or attached.",
      });
      return;
    }
    if (this.pendingByProxyId.has(proxyRequestId)) return;
    const requestId = this.generateId();
    const pending: PendingRequest = { requestId, proxyRequestId, operation };
    pending.timer = this.setTimer(() => {
      if (!this.pendingByRequestId.has(requestId)) return;
      this.takePending(pending);
      this.sendFrame({ kind: "browser.webauthn.cancel", requestId });
      void this.completeError(operation, proxyRequestId, {
        name: "NotAllowedError",
        message: "The WebAuthn request timed out waiting for the local Graft client.",
      });
    }, this.timeoutMs);
    this.pendingByRequestId.set(requestId, pending);
    this.pendingByProxyId.set(proxyRequestId, pending);
    const frame: BrowserWebAuthnRequest = {
      kind: "browser.webauthn.request",
      requestId,
      operation,
      ...(requestDetailsJson !== undefined ? { requestDetailsJson } : {}),
    };
    if (!this.sendFrame(frame)) {
      this.takePending(pending);
      void this.completeError(operation, proxyRequestId, {
        name: "NotAllowedError",
        message: "Graft is not connected to relay the WebAuthn request.",
      });
    }
  }

  private sendFrame(frame: WebAuthnProxyFrame): boolean {
    if (!this.send) return false;
    try {
      return this.send(frame);
    } catch {
      return false;
    }
  }

  private publishStatus(): void {
    if (!this.send) return;
    this.sendFrame({
      kind: "browser.webauthn.status",
      enabled: this.enabled,
      attached: this.attached,
      supported: this.api !== undefined,
      ...(this.lastError ? { error: this.lastError } : {}),
    });
  }

  private takePending(pending: PendingRequest): void {
    this.pendingByRequestId.delete(pending.requestId);
    this.pendingByProxyId.delete(pending.proxyRequestId);
    if (pending.timer !== undefined) this.clearTimer(pending.timer);
    pending.timer = undefined;
  }

  private failPending(name: string, message: string): void {
    const entries = [...this.pendingByRequestId.values()];
    for (const pending of entries) {
      this.takePending(pending);
      void this.completeError(pending.operation, pending.proxyRequestId, { name, message });
    }
  }

  private async complete(pending: PendingRequest, result: NativeWebAuthnResult): Promise<void> {
    if (!result.ok) {
      const error = result.error ?? {
        name: "NotAllowedError",
        message: "The local Graft client could not complete the WebAuthn request.",
      };
      await this.completeError(pending.operation, pending.proxyRequestId, error);
      return;
    }
    if (pending.operation === "isUvpaa") {
      if (typeof result.isUvpaa !== "boolean") {
        await this.completeError(pending.operation, pending.proxyRequestId, {
          name: "NotAllowedError",
          message: "Invalid isUvpaa result from the local Graft client.",
        });
        return;
      }
      await this.api
        ?.completeIsUvpaaRequest({ requestId: pending.proxyRequestId, isUvpaa: result.isUvpaa })
        .catch(() => undefined);
      return;
    }
    if (typeof result.responseJson !== "string") {
      await this.completeError(pending.operation, pending.proxyRequestId, {
        name: "NotAllowedError",
        message: "Invalid WebAuthn credential result from the local Graft client.",
      });
      return;
    }
    const details: WebAuthnResponseDetails = {
      requestId: pending.proxyRequestId,
      responseJson: result.responseJson,
    };
    if (pending.operation === "create")
      await this.api?.completeCreateRequest(details).catch(() => undefined);
    else await this.api?.completeGetRequest(details).catch(() => undefined);
  }

  private async completeError(
    operation: WebAuthnProxyOperation,
    proxyRequestId: number,
    error: WebAuthnProxyError,
  ): Promise<void> {
    if (!this.api) return;
    if (operation === "isUvpaa") {
      await this.api
        .completeIsUvpaaRequest({ requestId: proxyRequestId, isUvpaa: false })
        .catch(() => undefined);
      return;
    }
    const details: WebAuthnResponseDetails = { requestId: proxyRequestId, error };
    if (operation === "create")
      await this.api.completeCreateRequest(details).catch(() => undefined);
    else await this.api.completeGetRequest(details).catch(() => undefined);
  }
}
