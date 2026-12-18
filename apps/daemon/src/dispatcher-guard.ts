import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { performance } from "node:perf_hooks";
import { createRateLimitedFetch, isLoopbackUrl } from "@graft/utilities";
import {
  closeSharedOriginRateLimiter,
  originRateLimiter,
  sharedOriginRateLimiter,
} from "./origin-rate-limit.js";

export type DispatcherResetReason = "sleep-jump" | "network-change" | "proxy-change" | "manual";

export interface DispatcherResetEvent {
  type: "reset";
  reason: DispatcherResetReason;
  at: number;
  detail: string;
  previousGeneration: number;
  generation: number;
  previousRequests: number;
}

export interface DispatcherRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  timeoutMs?: number;
  maxBodyBytes?: number;
  /** Aborts the in-flight request when signalled, like fetch's signal. */
  signal?: AbortSignal;
}

export interface DispatcherResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface DispatcherGuardStatus {
  generation: number;
  checks: number;
  resets: number;
  lastCheckAt: number | null;
  lastReset: DispatcherResetEvent | null;
  running: boolean;
  pollMs: number;
  sleepJumpMs: number;
  networkFingerprint: string | null;
  proxyFingerprint: string | null;
  dispatcher: DispatcherStats;
}

export interface DispatcherStats {
  generation: number;
  requests: number;
  errors: number;
  activeSockets: number;
  createdAt: number;
  closed: boolean;
}

export interface HttpDispatcher {
  readonly generation: number;
  request(input: DispatcherRequest): Promise<DispatcherResponse>;
  stats(): DispatcherStats;
  close(): Promise<void>;
}

export class DispatcherError extends Error {
  override readonly name = "DispatcherError";
  readonly code: "DISPATCHER_TIMEOUT" | "DISPATCHER_NETWORK" | "DISPATCHER_BODY_LIMIT";

  constructor(
    code: "DISPATCHER_TIMEOUT" | "DISPATCHER_NETWORK" | "DISPATCHER_BODY_LIMIT",
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

export interface AgentDispatcherOptions {
  maxSockets?: number;
  keepAliveTimeoutMs?: number;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

function headerRecord(message: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(message.headers)) {
    if (value === undefined) continue;
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return headers;
}

/**
 * A keep-alive HTTP/HTTPS dispatcher pool. One instance owns its own agents, so
 * a reset can destroy every pooled socket and guarantee that later requests
 * open fresh TCP connections through the current network path.
 */
export class AgentDispatcher implements HttpDispatcher {
  readonly generation: number;
  private readonly httpAgent: HttpAgent;
  private readonly httpsAgent: HttpsAgent;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private requestCount = 0;
  private errorCount = 0;
  private readonly createdAt = Date.now();
  private closed = false;

  constructor(generation: number, options: AgentDispatcherOptions = {}) {
    this.generation = generation;
    const agentOptions = {
      keepAlive: true,
      maxSockets: options.maxSockets ?? 16,
      maxFreeSockets: options.maxSockets ?? 16,
      keepAliveMsecs: options.keepAliveTimeoutMs ?? 15_000,
    };
    this.httpAgent = new HttpAgent(agentOptions);
    this.httpsAgent = new HttpsAgent(agentOptions);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 8 * 1024 * 1024;
  }

  stats(): DispatcherStats {
    return {
      generation: this.generation,
      requests: this.requestCount,
      errors: this.errorCount,
      activeSockets: countSockets(this.httpAgent) + countSockets(this.httpsAgent),
      createdAt: this.createdAt,
      closed: this.closed,
    };
  }

  async request(input: DispatcherRequest): Promise<DispatcherResponse> {
    if (this.closed) {
      throw new DispatcherError("DISPATCHER_NETWORK", "Dispatcher is closed");
    }
    const target = new URL(input.url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new DispatcherError(
        "DISPATCHER_NETWORK",
        `Unsupported dispatcher URL scheme ${target.protocol}`,
      );
    }
    const isHttps = target.protocol === "https:";
    const method = (input.method ?? "GET").toUpperCase();
    const headers: OutgoingHttpHeaders = { ...(input.headers ?? {}) };
    const body = input.body;
    if (body !== undefined && headers["content-length"] === undefined) {
      headers["content-length"] = Buffer.byteLength(body as string | Buffer);
    }
    const timeoutMs = input.timeoutMs ?? this.timeoutMs;
    const maxBodyBytes = input.maxBodyBytes ?? this.maxBodyBytes;
    input.signal?.throwIfAborted();
    this.requestCount += 1;
    return new Promise<DispatcherResponse>((resolveResponse, rejectResponse) => {
      const request = (isHttps ? httpsRequest : httpRequest)(
        {
          protocol: target.protocol,
          hostname: target.hostname.replace(/^\[|\]$/g, ""),
          port: target.port || (isHttps ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let total = 0;
          response.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBodyBytes) {
              request.destroy();
              this.errorCount += 1;
              rejectResponse(
                new DispatcherError(
                  "DISPATCHER_BODY_LIMIT",
                  `Dispatcher response exceeded ${maxBodyBytes} bytes`,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            resolveResponse({
              url: input.url,
              status: response.statusCode ?? 0,
              statusText: response.statusMessage ?? "",
              headers: headerRecord(response),
              body: Buffer.concat(chunks),
            });
          });
          response.on("error", (error: Error) => {
            this.errorCount += 1;
            rejectResponse(error);
          });
        },
      );
      request.setTimeout(timeoutMs, () => {
        this.errorCount += 1;
        request.destroy(
          new DispatcherError(
            "DISPATCHER_TIMEOUT",
            `Dispatcher request to ${input.url} timed out after ${timeoutMs}ms`,
          ),
        );
      });
      request.on("error", (error: Error) => {
        this.errorCount += 1;
        rejectResponse(error);
      });
      const onAbort = (): void => {
        request.destroy(
          new DispatcherError(
            "DISPATCHER_NETWORK",
            `Dispatcher request to ${input.url} was aborted`,
          ),
        );
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });
      request.on("close", () => input.signal?.removeEventListener("abort", onAbort));
      if (body !== undefined) request.write(body);
      request.end();
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

function countSockets(agent: HttpAgent | HttpsAgent): number {
  let total = 0;
  for (const sockets of Object.values(agent.sockets ?? {})) {
    if (sockets) total += sockets.length;
  }
  return total;
}

function fetchTargetUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return (input as Request).url;
}

function fetchInitHeaders(
  init: RequestInit | undefined,
  request: Request | null,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const source = init?.headers ?? request?.headers;
  if (source instanceof Headers) {
    for (const [name, value] of source.entries()) headers[name.toLowerCase()] = value;
  } else if (Array.isArray(source)) {
    for (const [name, value] of source) headers[String(name).toLowerCase()] = String(value);
  } else if (source) {
    for (const [name, value] of Object.entries(source)) {
      if (value !== undefined) headers[name.toLowerCase()] = String(value);
    }
  }
  return headers;
}

function fetchInitBody(init: RequestInit | undefined): string | Buffer | undefined {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return Buffer.from(init.body);
  if (init?.body !== undefined && init?.body !== null) {
    throw new Error("createGuardedFetch accepts string or byte request bodies only");
  }
  return undefined;
}

function dispatchRequestFor(
  input: string | URL | Request,
  init: RequestInit | undefined,
): { request: DispatcherRequest; signal: AbortSignal | undefined } {
  const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
  const signal = init?.signal ?? request?.signal;
  const body = fetchInitBody(init);
  return {
    signal,
    request: {
      url: fetchTargetUrl(input),
      method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
      headers: fetchInitHeaders(init, request),
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    },
  };
}

function toFetchResponse(response: DispatcherResponse): Response {
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : new Uint8Array(response.body), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Create a `fetch`-shaped function that always uses the guard's current pool. */
export function createGuardedFetch(guard: DispatcherGuard): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { request, signal } = dispatchRequestFor(input, init);
    signal?.throwIfAborted();
    return toFetchResponse(await guard.request(request));
  }) as typeof fetch;
}

/** Stable serialisation of non-internal NIC addresses. */
export function networkFingerprint(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
  const rows: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      rows.push(`${name}|${entry.family}|${entry.address}|${entry.cidr ?? ""}`);
    }
  }
  return rows.sort().join(";");
}

export interface DispatcherGuardOptions {
  /** Wall-clock and NIC poll interval. Defaults to 10 s. */
  pollMs?: number;
  /** Minimum wall-clock jump that means the process slept. Defaults to 30 s. */
  sleepJumpMs?: number;
  /** Injectable NIC reader. */
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Injectable network fingerprint, overriding `interfaces`. */
  networkFingerprint?: () => string | Promise<string>;
  /** Configured proxy exit fingerprint; a change forces a reset. */
  proxyFingerprint?: () => string | null | Promise<string | null>;
  createDispatcher?: (generation: number) => HttpDispatcher;
  clock?: () => number;
  monotonic?: () => number;
  onReset?: (event: DispatcherResetEvent) => void | Promise<void>;
  onError?: (error: Error) => void;
  /** Structured JSON log line on every reset; no URL or IP is included. */
  log?: (line: string) => void;
  /** Start polling in the constructor. Defaults to false. */
  autoStart?: boolean;
}

/**
 * Watches for wall-clock sleep jumps and network/proxy identity changes, then
 * swaps in a fresh dispatcher pool and emits a typed reset event.
 */
export class DispatcherGuard {
  private readonly pollMs: number;
  private readonly sleepJumpMs: number;
  private readonly networkFingerprintFn: () => string | Promise<string>;
  private readonly proxyFingerprintFn: (() => string | null | Promise<string | null>) | null;
  private readonly createDispatcher: (generation: number) => HttpDispatcher;
  private readonly clock: () => number;
  private readonly monotonic: () => number;
  private readonly listeners = new Set<(event: DispatcherResetEvent) => void | Promise<void>>();
  private dispatcher: HttpDispatcher;
  private generation = 1;
  private lastWall: number;
  private lastMonotonic: number;
  private lastNetwork: string | null = null;
  private lastProxy: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  private stopped = false;
  private checks = 0;
  private resets = 0;
  private lastCheckAt: number | null = null;
  private lastReset: DispatcherResetEvent | null = null;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly log: ((line: string) => void) | undefined;

  constructor(options: DispatcherGuardOptions = {}) {
    this.pollMs = Math.max(250, options.pollMs ?? 10_000);
    this.sleepJumpMs = Math.max(1_000, options.sleepJumpMs ?? 30_000);
    this.networkFingerprintFn =
      options.networkFingerprint ??
      (() => networkFingerprint((options.interfaces ?? networkInterfaces)()));
    this.proxyFingerprintFn = options.proxyFingerprint ?? null;
    this.createDispatcher =
      options.createDispatcher ?? ((generation) => new AgentDispatcher(generation));
    this.clock = options.clock ?? (() => Date.now());
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.onError = options.onError;
    this.log = options.log;
    if (options.onReset) this.listeners.add(options.onReset);
    this.dispatcher = this.createDispatcher(this.generation);
    this.lastWall = this.clock();
    this.lastMonotonic = this.monotonic();
    if (options.autoStart) this.start();
  }

  get current(): HttpDispatcher {
    return this.dispatcher;
  }

  get generationCount(): number {
    return this.generation;
  }

  subscribe(listener: (event: DispatcherResetEvent) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async request(input: DispatcherRequest): Promise<DispatcherResponse> {
    return this.dispatcher.request(input);
  }

  /** Structured snapshot for health/status output; no socket or request data is exposed. */
  status(): DispatcherGuardStatus {
    return {
      generation: this.generation,
      checks: this.checks,
      resets: this.resets,
      lastCheckAt: this.lastCheckAt,
      lastReset: this.lastReset,
      running: this.timer !== null && !this.stopped,
      pollMs: this.pollMs,
      sleepJumpMs: this.sleepJumpMs,
      networkFingerprint: this.lastNetwork,
      proxyFingerprint: this.lastProxy,
      dispatcher: this.dispatcher.stats(),
    };
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.checkNow();
    this.timer = setInterval(() => {
      void this.checkNow();
    }, this.pollMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.dispatcher.close();
  }

  /** One deterministic poll. Safe to call from tests. */
  async checkNow(): Promise<DispatcherResetEvent | null> {
    if (this.checking || this.stopped) return null;
    this.checking = true;
    try {
      const now = this.clock();
      const monotonicNow = this.monotonic();
      const wallDelta = now - this.lastWall;
      const monotonicDelta = monotonicNow - this.lastMonotonic;
      this.lastWall = now;
      this.lastMonotonic = monotonicNow;
      this.checks += 1;
      this.lastCheckAt = now;
      const drift = wallDelta - monotonicDelta;
      if (drift > this.sleepJumpMs) {
        // The network path may have changed too; refresh both baselines so one wake is one reset.
        await this.baseline();
        return await this.reset(
          "sleep-jump",
          `Wall clock advanced ${Math.round(wallDelta)}ms while the process clock advanced ${Math.round(monotonicDelta)}ms`,
        );
      }
      return await this.identityReset();
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
      return null;
    } finally {
      this.checking = false;
    }
  }

  private async identityReset(): Promise<DispatcherResetEvent | null> {
    const network = await this.networkFingerprintFn();
    const networkChanged = this.lastNetwork !== null && network !== this.lastNetwork;
    this.lastNetwork = network;
    if (networkChanged) return this.reset("network-change", "Network interface addresses changed");
    if (!this.proxyFingerprintFn) return null;
    const proxy = (await this.proxyFingerprintFn()) ?? "";
    const proxyChanged = this.lastProxy !== null && proxy !== this.lastProxy;
    this.lastProxy = proxy;
    if (proxyChanged) return this.reset("proxy-change", "Configured proxy exit changed");
    return null;
  }

  private async baseline(): Promise<void> {
    try {
      this.lastNetwork = await this.networkFingerprintFn();
      if (this.proxyFingerprintFn) this.lastProxy = (await this.proxyFingerprintFn()) ?? "";
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Close the current pool, open a fresh one, and notify subscribers. */
  async reset(
    reason: DispatcherResetReason = "manual",
    detail = "Dispatcher reset requested",
  ): Promise<DispatcherResetEvent> {
    const previous = this.dispatcher;
    const previousStats = previous.stats();
    this.generation += 1;
    this.dispatcher = this.createDispatcher(this.generation);
    await previous.close().catch(() => undefined);
    const event: DispatcherResetEvent = {
      type: "reset",
      reason,
      at: this.clock(),
      detail,
      previousGeneration: previousStats.generation,
      generation: this.generation,
      previousRequests: previousStats.requests,
    };
    this.resets += 1;
    this.lastReset = event;
    this.log?.(
      JSON.stringify({
        type: "wake-reset",
        reason: event.reason,
        at: event.at,
        detail: event.detail,
        previousGeneration: event.previousGeneration,
        generation: event.generation,
        previousRequests: event.previousRequests,
      }),
    );
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        this.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return event;
  }
}

let sharedGuard: DispatcherGuard | undefined;
let sharedFetchFn: typeof fetch | undefined;

/** The daemon-wide guard: one pool, reset on sleep/network change, shared by its HTTP clients. */
export function sharedDispatcherGuard(): DispatcherGuard {
  if (!sharedGuard) {
    sharedGuard = new DispatcherGuard({
      log: (line) => process.stderr.write(`[graft-wake] ${line}\n`),
    });
  }
  return sharedGuard;
}

function sharedRateLimitedFetch(base: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = fetchTargetUrl(input);
    if (isLoopbackUrl(url)) return base(input, init);
    const limiter = originRateLimiter() ?? sharedOriginRateLimiter();
    return createRateLimitedFetch(base, limiter)(input, init);
  }) as typeof fetch;
}

/** A fetch-shaped client on the shared guard's current pool; starts its polling on first use. */
export function sharedGuardedFetch(): typeof fetch {
  if (!sharedFetchFn) {
    const guard = sharedDispatcherGuard();
    guard.start();
    sharedFetchFn = sharedRateLimitedFetch(createGuardedFetch(guard));
  }
  return sharedFetchFn;
}

/** The shared guard's structured status without creating one. */
export function dispatcherGuardStatus(): DispatcherGuardStatus | undefined {
  return sharedGuard?.status();
}

/** Stop the shared guard and close its pool. Safe to call when never started. */
export async function stopSharedDispatcherGuard(): Promise<void> {
  closeSharedOriginRateLimiter();
  if (!sharedGuard) return;
  const guard = sharedGuard;
  sharedGuard = undefined;
  sharedFetchFn = undefined;
  await guard.stop();
}
