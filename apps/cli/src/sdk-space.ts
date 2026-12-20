import { graftDataDirectory } from "@graft/location";

// Host-only SDK surface for Spaces: local SQLite leases, managed profile bindings, network
// doctor and scoped cookie seed. None of these helpers is an MCP tool.

function assertLocalSpaces(hostLabel: string): void {
  if (hostLabel !== "local")
    throw new Error(
      `EXECUTION_LOCATION_UNSUPPORTED: Spaces are local-only on this host; run the space action on ${hostLabel} instead of through a remote SDK connection.`,
    );
}

async function localSpaceManager(): Promise<import("./space-manager.js").SpaceManager> {
  const mod = await import("./space-manager.js");
  return new mod.SpaceManager({ dataDir: graftDataDirectory() });
}

async function withManager<T>(
  hostLabel: string,
  run: (manager: import("./space-manager.js").SpaceManager) => Promise<T>,
): Promise<T> {
  assertLocalSpaces(hostLabel);
  const manager = await localSpaceManager();
  try {
    return await run(manager);
  } finally {
    manager.close();
  }
}

export function listLocalSpaces(
  hostLabel: string,
): Promise<import("./space-manager.js").SpaceInfo[]> {
  return withManager(hostLabel, (manager) => manager.list());
}

export function createLocalSpace(
  hostLabel: string,
  name: string,
  options: import("./space-manager.js").CreateSpaceOptions = {},
): Promise<import("./space-manager.js").SpaceInfo> {
  return withManager(hostLabel, (manager) => manager.create(name, options));
}

export function useLocalSpace(
  hostLabel: string,
  name?: string,
  options: import("./space-manager.js").UseSpaceOptions = {},
): Promise<import("./space-manager.js").UseSpaceResult> {
  return withManager(hostLabel, (manager) => manager.use(name, options));
}

export function heartbeatLocalSpace(
  hostLabel: string,
  name: string,
  input: { token: string; owner?: string; ttlMs?: number },
): Promise<import("./space-manager.js").SpaceLease> {
  return withManager(hostLabel, (manager) => manager.heartbeat(name, input));
}

export function releaseLocalSpace(
  hostLabel: string,
  name: string,
  input: { token?: string; owner?: string } = {},
): Promise<{ name: string; released: boolean }> {
  return withManager(hostLabel, (manager) => manager.release(name, input));
}

export function stopLocalSpace(
  hostLabel: string,
  name?: string,
): Promise<import("./space-manager.js").StopSpaceResult> {
  return withManager(hostLabel, (manager) => manager.stop(name));
}

export function removeLocalSpace(
  hostLabel: string,
  name: string,
  options: { force?: boolean } = {},
): Promise<import("./space-manager.js").RemoveSpaceResult> {
  return withManager(hostLabel, (manager) => manager.remove(name, options));
}

export function localSpaceHealth(
  hostLabel: string,
  facts: Record<string, import("./space-health.js").SpaceObservedFacts> = {},
): Promise<import("./space-health.js").SpaceHealthEntry[]> {
  return withManager(hostLabel, async (manager) => {
    const health = await import("./space-health.js");
    const spaces = await manager.list();
    return spaces.map((space) =>
      health.classifySpaceHealth({
        space,
        ...(facts[space.name] ? { observed: facts[space.name] } : {}),
      }),
    );
  });
}

function doctorFactsFor(
  space: import("./space-manager.js").SpaceInfo | undefined,
  options: import("./space-doctor.js").InspectOptions,
): Record<string, unknown> {
  const facts: Record<string, unknown> = { ...(options.facts ?? {}) };
  const timezone = options.facts?.timezone ?? space?.timezone;
  const locale = options.facts?.locale ?? space?.locale;
  if (timezone) facts.timezone = timezone;
  if (locale) facts.locale = locale;
  return facts;
}

export function localSpaceDoctor(
  hostLabel: string,
  name?: string,
  options: import("./space-doctor.js").InspectOptions = {},
): Promise<import("./space-doctor.js").NetworkDoctorReport> {
  return withManager(hostLabel, async (manager) => {
    const doctor = await import("./space-doctor.js");
    const space = name ? await manager.get(name) : undefined;
    if (name && !space) throw new Error(`No Space named ${name}. See: graft space list`);
    const facts = doctorFactsFor(space, options);
    return doctor.inspectExitNetwork({
      ...options,
      ...(Object.keys(facts).length
        ? { facts: facts as import("./space-doctor.js").ExitNetworkFacts }
        : {}),
    });
  });
}

export function seedLocalSpace(
  hostLabel: string,
  name: string,
  input: { browser?: string; sourceProfile: string; domains: readonly string[] },
): Promise<import("./cookie-sync.js").CookieSyncReport> {
  return withManager(hostLabel, async (manager) => {
    const space = await manager.get(name);
    if (!space)
      throw new Error(
        `No Space named ${name}. Create it first: graft space create ${name} --isolated`,
      );
    if (space.kind !== "isolated" || !space.profile)
      throw new Error(
        `Space ${space.name} is Shared and uses your existing signed-in Chrome profile (no duplicate profile to seed).`,
      );
    const mod = await import("./cookie-sync.js");
    return mod.syncChromeCookies({ ...input, to: space.profile });
  });
}

// Public SDK exports for Spaces and network checks (host-only, never MCP tools).
export {
  SpaceManager,
  SpaceLockedError,
  SpaceLeaseError,
  SpaceUsageError,
  SHARED_SPACE,
  DEFAULT_LEASE_TTL_MS,
  spaceProfileName,
  validateSpaceName,
  type CreateSpaceOptions,
  type SpaceInfo,
  type SpaceKind,
  type SpaceLease,
  type SpaceLockSummary,
  type SpaceManagerDeps,
  type SpaceRecord,
  type UseSpaceOptions,
  type UseSpaceResult,
  type StopSpaceResult,
  type RemoveSpaceResult,
} from "./space-manager.js";
export {
  classifySpaceHealth,
  formatSpaceHealth,
  parseSpaceObservedFacts,
  type SpaceHealthEntry,
  type SpaceHealthStatus,
  type SpaceObservedFacts,
} from "./space-health.js";
export {
  classifyAsn,
  countryForLocale,
  countryForTimeZone,
  formatNetworkDoctorReport,
  inspectExitNetwork,
  matchLocale,
  matchTimezone,
  parseGeoJson,
  parseTrace,
  webrtcLeakStatus,
  dnsLeakStatus,
  type AsnClassification,
  type AsnKind,
  type ExitNetworkFacts,
  type InspectOptions,
  type LeakStatus,
  type NetworkDoctorReport,
  type NetworkProbe,
} from "./space-doctor.js";
