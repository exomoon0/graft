// Programmatic Node/TypeScript entry point for @exomoon0/graft. It talks to the running Graft
// daemon over the same local Core WebSocket as the CLI; it never spawns a child process or
// launches a browser of its own. Browser code runs in the user's connected Chrome through the
// daemon, and mapped site calls reuse the compiled Site -> API runtime directly in-process.
import { randomUUID } from "node:crypto";
import { buildExecutionReceipt, type ExecutionReceipt } from "@graft/protocol";
import { GraftClient as DaemonClient } from "./client.js";
import { errorTextOf, receiptPartsOf, receiptStatusOf } from "./receipt-util.js";
import { cellErrorMessage } from "./cell-run.js";
import { resolveHostTarget, resolveRemoteProfile } from "./remotes.js";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import {
  createLocalSpace,
  heartbeatLocalSpace,
  listLocalSpaces,
  localSpaceDoctor,
  localSpaceHealth,
  releaseLocalSpace,
  removeLocalSpace,
  seedLocalSpace,
  stopLocalSpace,
  useLocalSpace,
} from "./sdk-space.js";

export interface ConnectOptions {
  /** Default connected Chrome profile to use for eval and mapped calls (name from graft browsers). */
  browser?: string | undefined;
  /**
   * Remote daemon target: a name from `graft remote add` or a `ws://` / `wss://` URL.
   * Default: the local daemon named in core-connection.json.
   */
  host?: string | undefined;
  /** Daemon Core WebSocket URL (`ws://` or `wss://`). Default: core-connection.json. */
  daemonUrl?: string | undefined;
  /** Daemon token. For `host`, overrides the remote's configured token/env resolution. */
  token?: string | undefined;
  /**
   * Local ads/tracking blocking from the cached filter rules (on by default). Set `false` to opt out; omitted uses
   * the extension's stored `adBlock` setting. GRAFT_AD_BLOCK=0 also opts out.
   */
  adBlock?: boolean | undefined;
}

export interface GraftStatus {
  running: boolean;
  browsers: number;
}

/** Explicit ownership of one SDK connection: where work runs and where definitions came from. */
export interface SdkExecutionOwnership {
  executionHost: string;
  browserIdentity?: string;
  definitionSource: "local" | "remote";
}

export interface BrowserSummary {
  clientInstanceId: string;
  name?: string;
  tabs: number;
  sites: string[];
}

export interface SiteSummary {
  site: string;
  operations: number;
  updated: string;
  abilities: string[];
}

export interface EvalOptions {
  /** Connected Chrome profile to run this cell in. Default: connect's browser. */
  browser?: string | undefined;
  /** Cell timeout in milliseconds (the daemon's default is 60 s). */
  timeoutMs?: number | undefined;
  /** Per-eval ad/tracker blocker override; omitted uses connect's adBlock or the stored setting. */
  adBlock?: boolean | undefined;
}

export interface CallOptions {
  /** Connected Chrome profile to call in. Default: connect's browser. */
  browser?: string | undefined;
  /** Saved output shape name (same projection as `graft call --shape` and MCP mapped tools). */
  shape?: string | undefined;
}

export interface SitesOptions {
  /** Include zero-operation and loopback/LAN entries, like graft sites --all. */
  all?: boolean | undefined;
}

interface DaemonConnection {
  browsers(): Promise<Record<string, unknown>>;
  sites(): Promise<Record<string, unknown>>;
  browserRun(
    body: {
      code: string;
      session: string;
      timeoutMs?: number;
      browser?: string;
    },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

interface CellFailure {
  error?: string;
  detail?: string;
  output?: string;
}

interface BridgeConnection {
  run(
    code: string,
    options?: { session?: string; timeoutMs?: number; browser?: string },
  ): Promise<unknown>;
  status(): Promise<{ browsers: number }>;
  close(): void;
}

export class GraftClient {
  private closed = false;
  private last: ExecutionReceipt | undefined;

  private constructor(
    private readonly daemon: DaemonConnection,
    private readonly defaultBrowser: string | undefined,
    private readonly hostLabel: string,
    private readonly definitionSourceValue: "local" | "remote",
    private readonly adBlock: boolean | undefined,
  ) {}

  /** Where this client's browser work runs: "local" or the selected remote name/URL. */
  get executionHost(): string {
    return this.hostLabel;
  }

  /** The profile this client defaults to (from browser / --browser), when one was chosen. */
  get browserIdentity(): string | undefined {
    return this.defaultBrowser;
  }

  /** Where this client's mapped-site definitions come from: the local registry or remote daemon. */
  get definitionSource(): "local" | "remote" {
    return this.definitionSourceValue;
  }

  /** Explicit ownership snapshot for callers that want all three facts in one object. */
  ownership(): SdkExecutionOwnership {
    return {
      executionHost: this.hostLabel,
      ...(this.defaultBrowser ? { browserIdentity: this.defaultBrowser } : {}),
      definitionSource: this.definitionSourceValue,
    };
  }

  /** The explicit Verified / Failed / Outcome unknown receipt for the last eval/call. */
  get lastReceipt(): ExecutionReceipt | undefined {
    return this.last;
  }

  private recordReceipt(input: {
    operation: string;
    value?: unknown;
    error?: unknown;
    ok: boolean;
    guarantee?: "checked_receipt" | "structured_outcome";
  }): ExecutionReceipt {
    const errorText = errorTextOf(input.error);
    const parts = receiptPartsOf(input.value);
    const status = receiptStatusOf(parts, input.ok, errorText);
    const receipt = buildExecutionReceipt({
      executionId: randomUUID(),
      operation: input.operation,
      surface: "sdk",
      ...(input.guarantee ? { guarantee: input.guarantee } : {}),
      status,
      ok: input.ok,
      ...(errorText ? { error: errorText } : {}),
      ...(parts.actionReceipt ? { actionReceipt: parts.actionReceipt } : {}),
    });
    this.last = receipt;
    return receipt;
  }

  /** Opens one connection to the running Graft daemon. */
  static async connect(options: ConnectOptions = {}): Promise<GraftClient> {
    if (options.host !== undefined && options.daemonUrl !== undefined)
      throw new Error("Pass either host or daemonUrl to connect(), not both.");
    if (options.host !== undefined) {
      const target = await resolveHostTarget(options.host, {
        ...(options.token !== undefined ? { token: options.token } : {}),
      });
      const browser = resolveRemoteProfile(target, options.browser);
      const daemon = await DaemonClient.connect({
        endpoint: target.endpoint,
        token: target.token,
        invite: target.invite,
      });
      return new GraftClient(
        daemon,
        browser,
        target.name ?? target.endpoint,
        "remote",
        connectAdBlock(options),
      );
    }
    const daemon = await DaemonClient.connect({
      ...(options.daemonUrl !== undefined ? { endpoint: options.daemonUrl } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
    });
    return new GraftClient(daemon, options.browser, "local", "local", connectAdBlock(options));
  }

  /** Whether this client's connection was closed. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Graft daemon status: running, with the number of connected Chrome profiles. */
  async status(): Promise<GraftStatus> {
    const browsers = await this.browsers();
    return { running: true, browsers: browsers.length };
  }

  /** Connected Chrome profiles reported by the daemon. */
  async browsers(): Promise<BrowserSummary[]> {
    this.assertOpen();
    const reply = await this.daemon.browsers();
    if (typeof reply.error === "string") throw new Error(reply.error);
    return browserList(reply.browsers);
  }

  /** Mapped sites from the selected source (remote daemon for host, else local registry). */
  async sites(options: SitesOptions = {}): Promise<SiteSummary[]> {
    this.assertOpen();
    const { visibleSites } = await import("./sites-cmd.js");
    let raw: unknown;
    if (this.definitionSourceValue === "remote") {
      const reply = await this.daemon.sites();
      if (typeof reply.error === "string") throw new Error(reply.error);
      raw = reply.sites;
    } else {
      const { listSites } = await import("@browserkit/tools/site-to-api");
      raw = await listSites();
    }
    const listed = visibleSites(
      (Array.isArray(raw) ? raw : []) as {
        site: string;
        operations: number;
        updated: string;
        abilities: string[];
      }[],
      options.all === true,
    );
    return listed.map((entry) => ({
      site: entry.site,
      operations: entry.operations,
      updated: entry.updated,
      abilities: entry.abilities,
    }));
  }

  /**
   * Runs browser code in the user's Chrome through the daemon and resolves to the cell's value.
   * Variables and tabs persist across calls in the SDK session. A failed cell rejects with its
   * Graft error message (and attaches `code`, `detail` and `output`).
   */
  async eval<T = unknown>(code: string, options: EvalOptions = {}): Promise<T> {
    try {
      const value = await this.runCell(code, {
        session: "sdk",
        ...(options.browser !== undefined ? { browser: options.browser } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.adBlock !== undefined ? { adBlock: options.adBlock } : {}),
      });
      this.recordReceipt({
        operation: "browser_code",
        value,
        ok: true,
        guarantee: "structured_outcome",
      });
      return value as T;
    } catch (error) {
      this.recordReceipt({
        operation: "browser_code",
        error,
        ok: false,
        guarantee: "structured_outcome",
      });
      throw error;
    }
  }

  /**
   * Calls one mapped Site -> API operation in-process, using the same runtime and browser
   * scoping as `graft call`. Params are the operation's named inputs. `options.shape` projects
   * the answer through a saved output shape, exactly like `graft call --shape` and the MCP
   * mapped tools; an unknown shape fails closed before any site request.
   */
  async call<T = unknown>(
    site: string,
    operation: string,
    params: Record<string, unknown> = {},
    options: CallOptions = {},
  ): Promise<T> {
    this.assertOpen();
    const browser = options.browser ?? this.defaultBrowser;
    const { callMappedOperation } = await import("./mapped-call.js");
    try {
      const result = await callMappedOperation(site, operation, params, {
        ...(browser ? { browser } : {}),
        ...(options.shape !== undefined ? { shape: options.shape } : {}),
        connectedBrowsers: () => this.browsers(),
        bridge: async () => this.bridge(),
        context: "GraftClient.call",
      });
      this.recordReceipt({
        operation: "mapped.call",
        value: result,
        ok: true,
        guarantee: "checked_receipt",
      });
      return result as T;
    } catch (error) {
      this.recordReceipt({
        operation: "mapped.call",
        error,
        ok: false,
        guarantee: "checked_receipt",
      });
      throw error;
    }
  }

  /** Lists Spaces on this host's local data directory (local connections only). */
  async spaces(): Promise<import("./space-manager.js").SpaceInfo[]> {
    this.assertOpen();
    return listLocalSpaces(this.hostLabel);
  }

  /** Creates a Space (shared by default; isolated automatically with proxy/isolated options). */
  async createSpace(
    name: string,
    options: import("./space-manager.js").CreateSpaceOptions = {},
  ): Promise<import("./space-manager.js").SpaceInfo> {
    this.assertOpen();
    return createLocalSpace(this.hostLabel, name, options);
  }

  /** Acquires/renews the exclusive lease and ensures an isolated Space's managed profile. */
  async useSpace(
    name?: string,
    options: import("./space-manager.js").UseSpaceOptions = {},
  ): Promise<import("./space-manager.js").UseSpaceResult> {
    this.assertOpen();
    return useLocalSpace(this.hostLabel, name, options);
  }

  /** Renews a live Space lease; rejects when the lease was released, expired or taken over. */
  async heartbeatSpace(
    name: string,
    input: { token: string; owner?: string; ttlMs?: number },
  ): Promise<import("./space-manager.js").SpaceLease> {
    this.assertOpen();
    return heartbeatLocalSpace(this.hostLabel, name, input);
  }

  /** Releases a Space lease (optionally only the matching token/owner). */
  async releaseSpace(
    name: string,
    input: { token?: string; owner?: string } = {},
  ): Promise<{ name: string; released: boolean }> {
    this.assertOpen();
    return releaseLocalSpace(this.hostLabel, name, input);
  }

  /** Stops a Space: releases its lease and stops an isolated Space's managed Chrome profile. */
  async stopSpace(name?: string): Promise<import("./space-manager.js").StopSpaceResult> {
    this.assertOpen();
    return stopLocalSpace(this.hostLabel, name);
  }

  /** Removes a named Space and any isolated managed profile folder underneath it. */
  async removeSpace(
    name: string,
    options: { force?: boolean } = {},
  ): Promise<import("./space-manager.js").RemoveSpaceResult> {
    this.assertOpen();
    return removeLocalSpace(this.hostLabel, name, options);
  }

  /** Classifies every Space from live leases and optional caller-supplied observed facts. */
  async spaceHealth(
    options: { facts?: Record<string, import("./space-health.js").SpaceObservedFacts> } = {},
  ): Promise<import("./space-health.js").SpaceHealthEntry[]> {
    this.assertOpen();
    return localSpaceHealth(this.hostLabel, options.facts ?? {});
  }

  /** Exit-IP/ASN/timezone/locale/leak report for a Space (or the current route). */
  async spaceDoctor(
    name?: string,
    options: import("./space-doctor.js").InspectOptions = {},
  ): Promise<import("./space-doctor.js").NetworkDoctorReport> {
    this.assertOpen();
    return localSpaceDoctor(this.hostLabel, name, options);
  }

  /** Host-only thin wrapper over scoped cookie sync for an isolated Space. */
  async seedSpace(
    name: string,
    input: { browser?: string; sourceProfile: string; domains: readonly string[] },
  ): Promise<CookieSyncReport> {
    this.assertOpen();
    return seedLocalSpace(this.hostLabel, name, input);
  }

  /** Closes the daemon connection. Calling it again is harmless. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.daemon.close();
  }

  private assertOpen(): void {
    if (this.closed)
      throw new Error("This Graft client is closed. Call connect() to open a new connection.");
  }

  private async runCell(
    code: string,
    options: {
      session: string;
      browser?: string;
      timeoutMs?: number;
      adBlock?: boolean;
    },
  ): Promise<unknown> {
    this.assertOpen();
    const browser = options.browser ?? this.defaultBrowser;
    const adBlock = options.adBlock ?? this.adBlock;
    const result = await this.daemon.browserRun({
      code,
      session: options.session,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(browser ? { browser } : {}),
      ...(adBlock !== undefined ? { adBlock } : {}),
    });
    if (typeof result.error === "string" && result.error) throw cellError(result);
    return result.value;
  }

  private bridge(): BridgeConnection {
    return {
      run: (code, options = {}) =>
        this.runCell(code, {
          session: options.session ?? "sdk",
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.browser !== undefined ? { browser: options.browser } : {}),
          ...(this.adBlock !== undefined ? { adBlock: this.adBlock } : {}),
        }),
      status: async () => ({ browsers: (await this.browsers()).length }),
      close: () => undefined,
    };
  }
}

function connectAdBlock(options: ConnectOptions): boolean | undefined {
  if (options.adBlock !== undefined) return options.adBlock;
  return adBlockOptedOutByEnv(adBlockEnvValue()) ? false : undefined;
}

/** Opens one connection to a running Graft daemon. */
export async function connect(options: ConnectOptions = {}): Promise<GraftClient> {
  return GraftClient.connect(options);
}

function browserList(value: unknown): BrowserSummary[] {
  if (!Array.isArray(value)) return [];
  const browsers: BrowserSummary[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.clientInstanceId !== "string") continue;
    browsers.push({
      clientInstanceId: row.clientInstanceId,
      ...(typeof row.name === "string" ? { name: row.name } : {}),
      tabs: typeof row.tabs === "number" ? row.tabs : 0,
      sites: Array.isArray(row.sites)
        ? row.sites.filter((site): site is string => typeof site === "string")
        : [],
    });
  }
  return browsers;
}

function cellError(result: Record<string, unknown>): Error {
  const cell = result as CellFailure;
  const error = new Error(cellErrorMessage(cell)) as Error & {
    code?: string;
    detail?: string;
    output?: string;
  };
  if (cell.error) error.code = cell.error;
  if (cell.detail !== undefined) error.detail = cell.detail;
  if (cell.output !== undefined) error.output = cell.output;
  return error;
}

export {
  BundleDiffRadar,
  FastPoller,
  Http2Transport,
  HttpCache,
  LeaseQueue,
  OriginRateLimiter,
  XrayConfigError,
  XrayInspector,
  XraySelectorError,
  applyXrayOverlay,
  buildOverlayModel,
  buildOverlayScript,
  captureBundleSnapshot,
  clampInterval,
  compileUrlPattern,
  cookieHeader,
  createHttpCache,
  createRateLimitedFetch,
  defaultBundleRadarRoot,
  defaultHttpCachePath,
  defaultLeaseQueuePath,
  defaultRateLimiterPath,
  diffBundleSnapshots,
  diffSnapshots,
  exportXrayRecords,
  extractApiRoutes,
  extractAssetManifest,
  extractFlags,
  extractGraphqlOperations,
  extractXrayRecords,
  fetchCached,
  isLoopbackHost,
  isLoopbackUrl,
  isValidUrlPattern,
  loadXrayConfig,
  loadXrayConfigEnrichment,
  loadXrayEnrichment,
  matchUrlPattern,
  normaliseEnrichment,
  originOf,
  parseRetryAfter,
  parseXrayConfig,
  readPath,
  removeXrayOverlay,
  retryAfterFromHeaders,
  snapshotFromResponse,
  urlPatternSource,
} from "@graft/utilities";

export type {
  AssetManifest,
  BundleDiff,
  BundleSnapshot,
  CachedEntryInfo,
  CachedFetchInit,
  CachedFetchResponse,
  CaptureOptions,
  CaptureResult,
  ClaimOptions,
  EnqueueInput,
  EnqueueResult,
  FailOptions,
  FastPollerOptions,
  HttpCacheOptions,
  HttpCacheStats,
  JobRecord,
  JobStatus,
  LeaseHeartbeat,
  LeaseQueueOptions,
  LeaseQueueStats,
  ListJobsOptions,
  LoadedXrayConfig,
  MaintenanceOptions,
  MaintenanceReport,
  NewItemsEvent,
  NormalisedEnrichment,
  OriginRateLimiterOptions,
  OriginRateLimiterStatus,
  PathRead,
  PollCookie,
  PollDiff,
  PollResponse,
  PollResult,
  PollSnapshot,
  PollTransport,
  RadarOptions,
  RateLimitDecision,
  RateLimitLease,
  RateLimitRecordOptions,
  RateLimitReservation,
  ReclaimResult,
  RowChange,
  SnapshotRow,
  XrayCdpEvent,
  XrayCdpSource,
  XrayConfig,
  XrayEnrichmentSource,
  XrayEnrichmentValue,
  XrayEvaluateTarget,
  XrayExportFormat,
  XrayFieldSelector,
  XrayInspection,
  XrayInspectorOptions,
  XrayOverlayModel,
  XrayOverlayRow,
  XrayOverlaySettings,
  XrayPosition,
  XrayRecord,
  XrayRule,
  XrayStatus,
} from "@graft/utilities";

// Host-only local cookie sync SDK surface. These helpers read the local machine's Chrome
// profiles and write a stopped Graft-managed profile; they are never MCP tools and never
// return or log cookie values.
export interface ChromeBrowserRoot {
  id: string;
  label: string;
  userDataDir: string;
}

export interface CookieDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export interface ChromeProfileInfo {
  browser: string;
  userDataDir: string;
  directory: string;
  displayName: string;
  profileDir: string;
  cookieDb?: string;
}

export interface DiscoveredChromeBrowser {
  id: string;
  label: string;
  userDataDir: string;
  profiles: number;
  cookieDatabases: number;
}

export interface CookieSyncOptions {
  browser?: string;
  sourceProfile: string;
  domains: readonly string[];
  to: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CookieSyncDomainReport {
  domain: string;
  copied: number;
  replaced: number;
}

export interface CookieSyncReport {
  browser: string;
  sourceProfile: string;
  sourceProfileName: string;
  targetProfile: string;
  domains: CookieSyncDomainReport[];
  matched: number;
  copied: number;
  replaced: number;
}

export async function chromeUserDataRoots(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
  home?: string,
): Promise<ChromeBrowserRoot[]> {
  const mod = await import("./cookie-discovery.js");
  return mod.chromeUserDataRoots(platform, env, home);
}

export async function discoverChromeBrowsers(
  options: CookieDiscoveryOptions = {},
): Promise<DiscoveredChromeBrowser[]> {
  const mod = await import("./cookie-discovery.js");
  return mod.discoverChromeBrowsers(options);
}

export async function listChromeProfiles(
  browser: string,
  options: CookieDiscoveryOptions = {},
): Promise<ChromeProfileInfo[]> {
  const mod = await import("./cookie-discovery.js");
  return mod.listChromeProfiles(browser, options);
}

export async function resolveChromeProfile(
  browser: string,
  sourceProfile: string,
  options: CookieDiscoveryOptions = {},
): Promise<ChromeProfileInfo> {
  const mod = await import("./cookie-discovery.js");
  return mod.resolveChromeProfile(browser, sourceProfile, options);
}

export async function normalizeCookieDomain(input: string): Promise<string> {
  const mod = await import("./cookie-domain.js");
  return mod.normalizeCookieDomain(input);
}

export async function cookieHostMatches(hostKey: string, domain: string): Promise<boolean> {
  const mod = await import("./cookie-domain.js");
  return mod.cookieHostMatches(hostKey, domain);
}

export async function expandCookieDomains(inputs: readonly string[]): Promise<string[]> {
  const mod = await import("./cookie-domain.js");
  return mod.expandCookieDomains(inputs);
}

export async function syncChromeCookies(options: CookieSyncOptions): Promise<CookieSyncReport> {
  const mod = await import("./cookie-sync.js");
  return mod.syncChromeCookies(options);
}
export * from "./sdk-space.js";
