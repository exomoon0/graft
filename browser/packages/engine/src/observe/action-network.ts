// Bounded action-scoped network and page-error observer for action receipts.
// Captures XHR, Fetch, Script, and Document requests triggered by an action plus uncaught
// Runtime.exceptionThrown errors, while avoiding polling noise and unread no-store body hangs.

import { isStreamingResponse } from "../streaming-response.js";
import { scrubUrl } from "../native-browser-claw-port.js";

export const ACTION_NETWORK_CAP_MS = 1_500;
export const ACTION_NETWORK_QUIET_MS = 100;
export const MAX_FAILED_REQUESTS = 5;
export const MAX_PENDING_REQUESTS = 5;
export const MAX_PAGE_ERRORS = 3;

const TRACKED_TYPES = new Set(["XHR", "Fetch", "Script", "Document"]);

export interface ActionNetworkFailure {
  method: string;
  url: string;
  status?: number;
  error?: string;
}

export interface ActionNetworkPending {
  method: string;
  url: string;
}

export interface ActionNetworkSummary {
  waitedMs: number;
  requests: number;
  settled: boolean;
  pending: ActionNetworkPending[];
  failed: ActionNetworkFailure[];
  pageErrors: string[];
}

export interface NetworkTapEvent {
  method: string;
  params?: Record<string, unknown>;
}

export interface NetworkTapSource {
  on(handler: (event: NetworkTapEvent) => void): () => void;
}

export interface ObserveActionNetworkOptions {
  capMs?: number;
  quietMs?: number;
  /** Paths/signatures already polling before this action (ignored as background noise). */
  pollingPaths?: ReadonlySet<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface PendingEntry {
  method: string;
  url: string;
  startedAt: number;
  status?: number;
  noStoreSettled?: boolean;
}

const SENSITIVE_QUERY_PARAM =
  /(?:token|key|secret|auth|sig|signature|password|passwd|code|jwt|session|credential|cookie)/i;

/** Redacts userinfo, fragments, and secret-like query parameters for receipt output. */
export function redactNetworkUrl(raw: string): string {
  const base = scrubUrl(String(raw ?? ""));
  try {
    const parsed = new URL(base);
    for (const name of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM.test(name)) parsed.searchParams.set(name, "[REDACTED]");
    }
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    return parsed.toString().slice(0, 300);
  } catch {
    return base.split("#")[0]?.slice(0, 300) ?? "";
  }
}

export function networkPathKey(method: string, url: string): string {
  const verb = String(method || "GET").toUpperCase();
  try {
    const parsed = new URL(url);
    return `${verb} ${parsed.pathname || "/"}`;
  } catch {
    return `${verb} ${url.split(/[?#]/)[0] || "/"}`;
  }
}

function isTrackedResourceType(type: unknown): boolean {
  return typeof type === "string" && TRACKED_TYPES.has(type);
}

function hasNoStoreCacheControl(response: Record<string, unknown> | undefined): boolean {
  const headers = response?.headers;
  if (!headers || typeof headers !== "object") return false;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === "cache-control" && /no-store/i.test(String(value ?? ""))) {
      return true;
    }
  }
  return false;
}

function isPollingInitiator(params: Record<string, unknown>): boolean {
  const initiator = params.initiator as
    { stack?: { callFrames?: { functionName?: string }[] } } | undefined;
  const frames = initiator?.stack?.callFrames;
  if (!Array.isArray(frames)) return false;
  return frames.some((frame) => {
    const fn = String(frame?.functionName ?? "");
    return /setInterval|poll/i.test(fn);
  });
}

function formatPageError(params: Record<string, unknown>): string {
  const details = params.exceptionDetails as
    { text?: string; exception?: { description?: string; value?: unknown } } | undefined;
  const raw =
    details?.exception?.description ||
    (typeof details?.exception?.value === "string" ? details.exception.value : "") ||
    details?.text ||
    "Uncaught exception";
  return raw.split("\n")[0]?.replace(/\s+/g, " ").trim().slice(0, 200) || "Uncaught exception";
}

function shortTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname || "/"}${parsed.search ? parsed.search : ""}`.slice(0, 120);
  } catch {
    return url.slice(0, 120);
  }
}

/** Compact single-line summary for action receipt output alongside a snapshot delta. */
export function formatActionNetworkLine(summary: ActionNetworkSummary): string {
  const count = summary.requests;
  const parts: string[] = [];
  if (count === 0 && summary.failed.length === 0 && summary.pageErrors.length === 0) {
    return `network: quiet (0 requests, ${summary.waitedMs}ms)`;
  }
  const head = summary.settled
    ? `network: waited ${summary.waitedMs}ms for ${count} req`
    : `network: waited ${summary.waitedMs}ms for ${count} req (${summary.pending.length} pending: ${summary.pending.map((p) => `${p.method} ${shortTarget(p.url)}`).join(", ")})`;
  parts.push(head);
  if (summary.failed.length) {
    const failed = summary.failed
      .map((f) => `${f.method} ${shortTarget(f.url)} ${f.status ?? f.error ?? "failed"}`)
      .join(", ");
    parts.push(`failed: ${failed}`);
  }
  if (summary.pageErrors.length) {
    parts.push(`errors: ${summary.pageErrors.join(" | ")}`);
  }
  return parts.join("; ");
}

/** Stateful collector usable both with a live CDP tap and in offline deterministic tests. */
export class ActionNetworkCollector {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly seenIds = new Set<string>();
  private readonly seenPathCounts = new Map<string, number>();
  private readonly failed: ActionNetworkFailure[] = [];
  private readonly pageErrors: string[] = [];
  private readonly pollingPaths: ReadonlySet<string>;
  private lastActivityAt: number;
  private totalRequests = 0;

  constructor(
    readonly startedAt: number,
    pollingPaths: ReadonlySet<string> = new Set(),
  ) {
    this.lastActivityAt = startedAt;
    this.pollingPaths = pollingPaths;
  }

  /** Record a pre-action request signature so recurring background polling does not stall settle. */
  recordBaselineRequest(method: string, url: string): void {
    const key = networkPathKey(method, url);
    this.seenPathCounts.set(key, (this.seenPathCounts.get(key) ?? 0) + 1);
  }

  handle(event: NetworkTapEvent, at: number): void {
    const params = event.params ?? {};
    if (event.method === "Runtime.exceptionThrown") {
      if (this.pageErrors.length < MAX_PAGE_ERRORS) {
        this.pageErrors.push(formatPageError(params));
      }
      return;
    }
    if (event.method === "Network.requestWillBeSent") {
      if (!isTrackedResourceType(params.type)) return;
      const requestId = String(params.requestId ?? "");
      if (!requestId || this.seenIds.has(requestId)) return;
      const request = (params.request ?? {}) as { method?: string; url?: string };
      const method = String(request.method ?? "GET")
        .toUpperCase()
        .slice(0, 16);
      const rawUrl = String(request.url ?? "");
      const pathKey = networkPathKey(method, rawUrl);
      const priorCount = this.seenPathCounts.get(pathKey) ?? 0;
      const isNoisePolling =
        method === "GET" &&
        (this.pollingPaths.has(pathKey) ||
          priorCount >= 2 ||
          (priorCount >= 1 && isPollingInitiator(params)));
      this.seenPathCounts.set(pathKey, priorCount + 1);
      if (isNoisePolling) return;

      this.seenIds.add(requestId);
      this.totalRequests += 1;
      this.pending.set(requestId, {
        method,
        url: redactNetworkUrl(rawUrl),
        startedAt: at,
      });
      this.lastActivityAt = at;
      return;
    }
    if (event.method === "Network.responseReceived") {
      const requestId = String(params.requestId ?? "");
      const entry = this.pending.get(requestId);
      if (!entry) return;
      const response = params.response as Record<string, unknown> | undefined;
      const status = Number(response?.status ?? 0);
      if (status > 0) entry.status = status;
      if (status >= 400) {
        this.pushFailure({ method: entry.method, url: entry.url, status });
      }
      // Avoid hanging on unread no-store fetch bodies or streaming SSE responses.
      if (isStreamingResponse(response) || hasNoStoreCacheControl(response)) {
        entry.noStoreSettled = true;
        this.pending.delete(requestId);
        this.lastActivityAt = at;
      }
      return;
    }
    if (event.method === "Network.loadingFinished") {
      const requestId = String(params.requestId ?? "");
      if (this.pending.delete(requestId)) {
        this.lastActivityAt = at;
      }
      return;
    }
    if (event.method === "Network.loadingFailed") {
      const requestId = String(params.requestId ?? "");
      const entry = this.pending.get(requestId);
      if (!entry) return;
      this.pending.delete(requestId);
      this.lastActivityAt = at;
      if (params.canceled !== true) {
        this.pushFailure({
          method: entry.method,
          url: entry.url,
          ...(entry.status ? { status: entry.status } : {}),
          error: String(params.errorText ?? "failed").slice(0, 120),
        });
      }
    }
  }

  private pushFailure(failure: ActionNetworkFailure): void {
    const exists = this.failed.some(
      (item) =>
        item.method === failure.method &&
        item.url === failure.url &&
        item.status === failure.status &&
        item.error === failure.error,
    );
    if (!exists && this.failed.length < MAX_FAILED_REQUESTS) {
      this.failed.push(failure);
    }
  }

  isQuiet(at: number, quietMs: number): boolean {
    return this.pending.size === 0 && at - this.lastActivityAt >= quietMs;
  }

  summary(at: number): ActionNetworkSummary {
    const pendingList: ActionNetworkPending[] = [...this.pending.values()]
      .slice(0, MAX_PENDING_REQUESTS)
      .map((entry) => ({ method: entry.method, url: entry.url }));
    return {
      waitedMs: Math.max(0, Math.round(at - this.startedAt)),
      requests: this.totalRequests,
      settled: this.pending.size === 0,
      pending: pendingList,
      failed: this.failed.slice(0, MAX_FAILED_REQUESTS),
      pageErrors: this.pageErrors.slice(0, MAX_PAGE_ERRORS),
    };
  }
}

/**
 * Runs `action` while observing action-scoped CDP network and page-error events, then waits up
 * to `capMs` (default 1500ms) with a `quietMs` (default 100ms) grace period after activity stops.
 */
export async function observeActionNetwork<T>(
  tap: NetworkTapSource,
  action: () => Promise<T>,
  options: ObserveActionNetworkOptions = {},
): Promise<{ result: T; network: ActionNetworkSummary; networkSummary: string }> {
  const capMs = Math.max(0, options.capMs ?? ACTION_NETWORK_CAP_MS);
  const quietMs = Math.max(0, options.quietMs ?? ACTION_NETWORK_QUIET_MS);
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const collector = new ActionNetworkCollector(now(), options.pollingPaths);
  const off = tap.on((event) => collector.handle(event, now()));
  try {
    const result = await action();
    const waitStart = now();
    const deadline = waitStart + capMs;
    while (now() < deadline) {
      if (collector.isQuiet(now(), quietMs)) break;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(25, remaining));
    }
    const network = collector.summary(now());
    // Ensure waitedMs reflects actual post-action settle wait bounded by capMs.
    network.waitedMs = Math.min(capMs, Math.max(0, Math.round(now() - waitStart)));
    return { result, network, networkSummary: formatActionNetworkLine(network) };
  } finally {
    off();
  }
}
