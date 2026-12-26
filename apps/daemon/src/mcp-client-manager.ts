import { Client, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import type { CapabilityDefinition, McpCapability } from "@graft/domain";
import type { CapabilityRegistry } from "./capability-registry.js";
import { McpTransportAdapter, type McpTransport } from "./mcp-transport-adapter.js";
import {
  MCP_REQUEST_TIMEOUT_MS,
  boundValue,
  boundedString,
  boundedTools,
  capabilitySignature,
  hash,
  mcpCallTimeoutError,
  requestDeadline,
  validateArguments,
} from "./mcp-client-utilities.js";

const CONNECTION_TIMEOUT_MS = 10_000;
const MCP_SDK_VERSION = "2.2.0";
const MAX_OPEN_CLIENTS = 4;
const IDLE_CLIENT_MS = 5 * 60_000;
/** A tool listing is reused this long; a `tools/list_changed` notification or reconnect drops it sooner. */
export const DISCOVERY_TTL_MS = 30_000;

export interface McpClientManagerOptions {
  /** Clock for the discovery cache (tests). */
  now?: () => number;
  discoveryTtlMs?: number;
  /** Per-request deadline for discovery and tool calls (tests). */
  requestTimeoutMs?: number;
  /** Handshake deadline when opening a new client (tests). */
  connectionTimeoutMs?: number;
}

interface ManagedClient {
  signature: string;
  client: Client;
  transport: McpTransport;
  lastUsedAt: number;
  connectedAt: string;
  serverVersion: unknown;
  protocolVersion: string | undefined;
  serverCapabilities: unknown;
}

interface DiscoveredTools {
  signature: string;
  /** The hash pinned by the last explicit listing; a call never runs against a different one. */
  schemaHash: string;
  tools: Tool[];
  advertisedCount: number;
  fetchedAt: number;
  /** Set by `tools/list_changed`: the next use refetches instead of trusting the cache. */
  stale: boolean;
}

export class McpClientManager {
  private readonly clients = new Map<string, ManagedClient>();
  private readonly discovered = new Map<string, DiscoveredTools>();
  /** One handshake per capability at a time: concurrent callers never spawn duplicate clients. */
  private readonly opening = new Map<string, Promise<ManagedClient>>();
  private readonly transportAdapter = new McpTransportAdapter();

  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly connectionTimeoutMs: number;

  constructor(
    private readonly registry: Pick<CapabilityRegistry, "snapshot">,
    options: McpClientManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.discoveryTtlMs ?? DISCOVERY_TTL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? MCP_REQUEST_TIMEOUT_MS;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? CONNECTION_TIMEOUT_MS;
  }

  async listMcpTools(serverId?: string, signal?: AbortSignal): Promise<unknown> {
    const snapshot = await this.registry.snapshot();
    const candidates = snapshot.capabilities.filter(
      (item): item is McpCapability => item.kind === "mcp" && (!serverId || item.id === serverId),
    );
    if (serverId && !candidates.length)
      throw new Error(`MCP capability '${serverId}' is not registered.`);
    const servers = [];
    for (const capability of candidates) {
      try {
        const managed = await this.ensureClient(capability, signal);
        const { tools, advertisedCount } = await this.discoverForListing(
          capability.id,
          managed,
          signal,
        );
        servers.push({
          serverId: capability.id,
          displayName: capability.displayName,
          connection: "connected",
          sdkVersion: MCP_SDK_VERSION,
          serverVersion: managed.serverVersion,
          protocolVersion: managed.protocolVersion,
          serverCapabilities: boundValue(managed.serverCapabilities),
          connectedAt: managed.connectedAt,
          advertisedToolCount: advertisedCount,
          returnedToolCount: tools.length,
          toolsTruncated: tools.length < advertisedCount,
          tools: tools.map((tool) => ({
            serverId: capability.id,
            name: tool.name,
            description: boundedString(tool.description ?? "", 1000),
            inputSchema: boundValue(tool.inputSchema),
          })),
        });
      } catch {
        await this.invalidate(capability.id);
        if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: discovery was cancelled.");
        servers.push({
          serverId: capability.id,
          displayName: capability.displayName,
          connection: "unreachable",
          error: "MCP_CONNECTION_FAILED",
          tools: [],
        });
      }
    }
    return { registryRevision: snapshot.revision, servers };
  }

  async callMcpTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const capability = await this.requireMcpCapability(serverId);
    const { managed, tool } = await this.resolveAdvertisedTool(
      capability,
      serverId,
      toolName,
      signal,
    );
    const validatedArguments = await validateArguments(tool.inputSchema, args);
    const result = await this.invokeMcpTool(
      serverId,
      toolName,
      managed,
      tool,
      validatedArguments,
      signal,
    );
    return boundValue({
      serverId,
      toolName,
      isError: result.isError === true,
      content: result.content,
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: result.structuredContent }),
    });
  }

  async verify(capability: McpCapability, signal?: AbortSignal): Promise<string> {
    await this.invalidate(capability.id);
    const managed = await this.ensureClient(capability, signal);
    let result: Awaited<ReturnType<Client["listTools"]>>;
    const deadline = requestDeadline(signal, this.requestTimeoutMs);
    try {
      result = await managed.client.listTools(undefined, {
        cacheMode: "refresh",
        signal: deadline.signal,
      });
    } catch {
      await this.invalidate(capability.id);
      if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: verification was cancelled.");
      if (deadline.timedOut())
        throw new Error(
          `MCP_CONNECTION_FAILED: the configured server did not answer tool discovery within ${this.requestTimeoutMs} ms.`,
        );
      throw new Error(
        "MCP_CONNECTION_FAILED: the configured server did not complete tool discovery.",
      );
    } finally {
      deadline.dispose();
    }
    return `MCP handshake succeeded; SDK ${MCP_SDK_VERSION}; protocol ${managed.protocolVersion ?? "unknown"}; ${result.tools.length} tools.`;
  }

  status(): ReadonlyArray<{ capabilityId: string; state: "client_open" | "not_connected" }> {
    return [...this.clients.keys()].map((capabilityId) => ({ capabilityId, state: "client_open" }));
  }

  async invalidate(capabilityId: string): Promise<void> {
    this.discovered.delete(capabilityId);
    const managed = this.clients.get(capabilityId);
    this.clients.delete(capabilityId);
    if (managed) await closeManaged(managed);
  }

  async closeAll(): Promise<void> {
    const current = [...this.clients.values()];
    this.clients.clear();
    this.discovered.clear();
    await Promise.all(current.map(closeManaged));
  }

  /** True when the server's notification marked the listing stale (tests and status). */
  isDiscoveryStale(capabilityId: string): boolean {
    return this.discovered.get(capabilityId)?.stale ?? true;
  }

  private fresh(entry: DiscoveredTools | undefined, signature: string): boolean {
    return (
      !!entry &&
      !entry.stale &&
      entry.signature === signature &&
      this.now() - entry.fetchedAt < this.ttlMs
    );
  }

  /** An explicit listing reuses a fresh cache, or refetches and pins the new schema hash. */
  private async discoverForListing(
    capabilityId: string,
    managed: ManagedClient,
    signal?: AbortSignal,
  ): Promise<DiscoveredTools> {
    const cached = this.discovered.get(capabilityId);
    if (cached && this.fresh(cached, managed.signature)) return cached;
    const deadline = requestDeadline(signal, this.requestTimeoutMs);
    let result: Awaited<ReturnType<Client["listTools"]>>;
    try {
      result = await managed.client.listTools(undefined, {
        cacheMode: "refresh",
        signal: deadline.signal,
      });
    } catch (error) {
      if (deadline.timedOut() && !signal?.aborted)
        throw new Error(
          `MCP_CONNECTION_FAILED: the configured server did not answer tools/list within ${this.requestTimeoutMs} ms.`,
          { cause: error },
        );
      throw error;
    } finally {
      deadline.dispose();
    }
    const tools = boundedTools(result.tools);
    const entry: DiscoveredTools = {
      signature: managed.signature,
      schemaHash: hash(tools),
      tools,
      advertisedCount: result.tools.length,
      fetchedAt: this.now(),
      stale: false,
    };
    this.discovered.set(capabilityId, entry);
    return entry;
  }

  private markStale(capabilityId: string, managed: ManagedClient): void {
    const entry = this.discovered.get(capabilityId);
    if (entry && this.clients.get(capabilityId) === managed) entry.stale = true;
  }

  private async ensureClient(
    capability: McpCapability,
    signal?: AbortSignal,
  ): Promise<ManagedClient> {
    if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: the request was cancelled.");
    await this.evictIdle();
    const signature = capabilitySignature(capability);
    const reusable = await this.reusableClient(capability.id, signature);
    if (reusable) return reusable;
    if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: the request was cancelled.");
    const pending = this.opening.get(capability.id);
    if (pending) {
      return awaitWithAbort(
        pending,
        signal,
        "MCP_REQUEST_CANCELLED: connection setup was cancelled.",
      );
    }
    await this.makeClientRoom();
    if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: the request was cancelled.");
    const raced = this.clients.get(capability.id);
    if (raced?.signature === signature) {
      raced.lastUsedAt = Date.now();
      return raced;
    }
    const racedOpening = this.opening.get(capability.id);
    if (racedOpening) {
      return awaitWithAbort(
        racedOpening,
        signal,
        "MCP_REQUEST_CANCELLED: connection setup was cancelled.",
      );
    }
    const start = this.startOpening(capability, signature);
    return awaitWithAbort(start, signal, "MCP_REQUEST_CANCELLED: connection setup was cancelled.");
  }

  private startOpening(capability: McpCapability, signature: string): Promise<ManagedClient> {
    const existing = this.opening.get(capability.id);
    if (existing) return existing;
    const opening = this.openClient(capability, signature).finally(() => {
      if (this.opening.get(capability.id) === opening) this.opening.delete(capability.id);
    });
    this.opening.set(capability.id, opening);
    // A caller may abort while the shared handshake continues; keep its eventual failure handled.
    void opening.catch(() => undefined);
    return opening;
  }

  private async reusableClient(
    capabilityId: string,
    signature: string,
  ): Promise<ManagedClient | undefined> {
    const existing = this.clients.get(capabilityId);
    if (existing?.signature === signature) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) await this.invalidate(capabilityId);
  }

  private async makeClientRoom(): Promise<void> {
    while (this.clients.size >= MAX_OPEN_CLIENTS) {
      const oldest = [...this.clients.entries()].sort(
        (a, b) => a[1].lastUsedAt - b[1].lastUsedAt,
      )[0];
      if (!oldest) break;
      await this.invalidate(oldest[0]);
    }
  }

  private async openClient(capability: McpCapability, signature: string): Promise<ManagedClient> {
    const opened: { managed?: ManagedClient } = {};
    const client = new Client(
      { name: "graft-mcp-client", version: "1.0.0" },
      {
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              if (opened.managed) this.markStale(capability.id, opened.managed);
            },
          },
        },
      },
    );
    const transport = this.transportAdapter.create(capability);
    try {
      await client.connect(transport, { timeout: this.connectionTimeoutMs });
    } catch {
      await client.close().catch(() => {});
      throw new Error(
        `MCP_CONNECTION_FAILED: the configured server did not complete its handshake within ${this.connectionTimeoutMs} ms.`,
      );
    }
    const managed: ManagedClient = {
      signature,
      client,
      transport,
      lastUsedAt: Date.now(),
      connectedAt: new Date().toISOString(),
      serverVersion: client.getServerVersion() ?? null,
      protocolVersion: client.getNegotiatedProtocolVersion(),
      serverCapabilities: client.getServerCapabilities() ?? {},
    };
    opened.managed = managed;
    this.clients.set(capability.id, managed);
    return managed;
  }

  private async requireMcpCapability(serverId: string): Promise<McpCapability> {
    const capability = (await this.registry.snapshot()).capabilities.find(
      (item): item is McpCapability => item.kind === "mcp" && item.id === serverId,
    );
    if (!capability) throw new Error(`MCP capability '${serverId}' is not registered.`);
    return capability;
  }

  private async resolveAdvertisedTool(
    capability: McpCapability,
    serverId: string,
    toolName: string,
    signal?: AbortSignal,
  ): Promise<{ managed: ManagedClient; tool: Tool }> {
    const advertised = this.discovered.get(serverId);
    if (!advertised)
      throw new Error("MCP_DISCOVER_FIRST: list this server's tools before invoking one.");
    const managed = await this.ensureClient(capability, signal);
    if (advertised.signature !== managed.signature)
      throw new Error(
        "CAPABILITY_CHANGED: the server tool list or input schema changed; rediscover tools.",
      );
    const tools = this.fresh(advertised, managed.signature)
      ? advertised.tools
      : await this.recheckPinned(serverId, managed, advertised, signal);
    const tool = tools.find((item) => item.name === toolName);
    if (!tool) throw new Error(`MCP tool '${serverId}:${toolName}' is not available.`);
    return { managed, tool };
  }

  /** The cache expired or the server announced a change: refetch and hold it to the pinned hash. */
  private async recheckPinned(
    serverId: string,
    managed: ManagedClient,
    advertised: DiscoveredTools,
    signal?: AbortSignal,
  ): Promise<Tool[]> {
    let refreshed: Awaited<ReturnType<Client["listTools"]>>;
    const deadline = requestDeadline(signal, this.requestTimeoutMs);
    try {
      refreshed = await managed.client.listTools(undefined, {
        cacheMode: "refresh",
        signal: deadline.signal,
      });
    } catch {
      await this.invalidate(serverId);
      if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: tool discovery was cancelled.");
      if (deadline.timedOut())
        throw new Error(
          `MCP_CONNECTION_FAILED: the configured server did not answer tools/list within ${this.requestTimeoutMs} ms.`,
        );
      throw new Error("MCP_CONNECTION_FAILED: the configured server stopped responding.");
    } finally {
      deadline.dispose();
    }
    const tools = boundedTools(refreshed.tools);
    if (advertised.schemaHash !== hash(tools)) {
      advertised.stale = true;
      throw new Error(
        "CAPABILITY_CHANGED: the server tool list or input schema changed; rediscover tools.",
      );
    }
    advertised.tools = tools;
    advertised.fetchedAt = this.now();
    advertised.stale = false;
    return tools;
  }

  private async invokeMcpTool(
    serverId: string,
    toolName: string,
    managed: ManagedClient,
    tool: Tool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const deadline = requestDeadline(signal, this.requestTimeoutMs);
    try {
      return await managed.client.callTool(
        { name: toolName, arguments: args },
        { signal: deadline.signal, toolDefinition: tool },
      );
    } catch {
      if (signal?.aborted) throw new Error("MCP_REQUEST_CANCELLED: the tool call was cancelled.");
      if (deadline.timedOut()) {
        // A timed-out write may still have reached the site; drop the pinned client and hand the
        // caller the re-read contract instead of a generic failure that invites a blind retry.
        await this.invalidate(serverId);
        throw mcpCallTimeoutError(this.requestTimeoutMs);
      }
      await this.invalidate(serverId);
      throw new Error("MCP_CALL_FAILED: the configured server did not complete the tool call.");
    } finally {
      deadline.dispose();
    }
  }

  private async evictIdle(): Promise<void> {
    const stale = [...this.clients.entries()].filter(
      ([, client]) => Date.now() - client.lastUsedAt > IDLE_CLIENT_MS,
    );
    for (const [id] of stale) await this.invalidate(id);
  }
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error(message));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function closeManaged(managed: ManagedClient): Promise<void> {
  await managed.client.close().catch(() => {});
}

export function isMcpCapability(value: CapabilityDefinition): value is McpCapability {
  return value.kind === "mcp";
}
