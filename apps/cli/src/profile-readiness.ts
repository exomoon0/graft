// Managed-profile readiness levels and their next-step hints. The Chrome process can be alive
// while its extension is not connected or the daemon has not registered control yet; each level
// is reported honestly instead of calling every live pid "running".

export type ProfileReadiness =
  "stopped" | "process_started" | "extension_connected" | "control_ready";

export interface ReadinessFields {
  extensionConnected?: boolean;
  controlReady?: boolean;
  nextStep?: string;
}

export interface ReadinessEntry {
  name: string;
  pid?: number | undefined;
  port: number;
  clientInstanceId?: string | undefined;
}

export interface ProfileEntryStatus extends ReadinessFields {
  status: "running" | "stopped";
  readiness: ProfileReadiness;
}

export function endpointNextStep(name: string, entry: ReadinessEntry): string {
  return `Chrome process is running for profile ${name} (pid ${entry.pid}, port ${entry.port}) but its debugging endpoint is not answering. Restart it: graft browsers stop ${name} && graft browsers ensure ${name}.`;
}

export function extensionNextStep(name: string, entry: ReadinessEntry): string {
  return `Chrome process is running for profile ${name} (pid ${entry.pid}, port ${entry.port}) but the Graft extension is not connected. Open chrome://extensions in that profile and enable or reload Graft, then run: graft browsers ensure ${name}.`;
}

export function daemonNextStep(name: string): string {
  return `Graft's extension is connected in profile ${name}, but the Graft daemon does not list it as control-ready yet. Check \`graft status\`; if the daemon is not running, open Chrome with Graft or start it, then reload Graft in this profile and retry: graft browsers ensure ${name}.`;
}

export function withReadiness<T extends { name: string; pid?: number | undefined }>(
  entry: T,
  alive: boolean,
  readiness?: ProfileReadiness,
  extra: ReadinessFields = {},
): T & ProfileEntryStatus {
  const resolved: ProfileReadiness = alive ? (readiness ?? "process_started") : "stopped";
  return {
    ...entry,
    status: alive ? "running" : "stopped",
    readiness: resolved,
    ...(alive && resolved === "process_started" && !extra.nextStep
      ? { nextStep: `Check extension and daemon readiness: graft browsers ensure ${entry.name}.` }
      : {}),
    ...extra,
  };
}

export interface LiveReadinessInput<T extends ReadinessEntry> {
  name: string;
  entry: T;
  alive: boolean;
  isReady: () => Promise<boolean>;
  readInstanceId: () => Promise<string | undefined>;
  controlReady?: (clientInstanceId: string) => Promise<boolean>;
  onInstance?: (instanceId: string) => Promise<void>;
}

export async function assessLiveEntry<T extends ReadinessEntry>(
  input: LiveReadinessInput<T>,
): Promise<T & ProfileEntryStatus> {
  const { name, entry, alive } = input;
  if (!alive) return withReadiness(entry, false);
  if (!(await input.isReady()))
    return withReadiness(entry, true, "process_started", {
      extensionConnected: false,
      controlReady: false,
      nextStep: endpointNextStep(name, entry),
    });
  const instanceId = await input.readInstanceId().catch(() => undefined);
  if (!instanceId)
    return withReadiness(entry, true, "process_started", {
      extensionConnected: false,
      controlReady: false,
      nextStep: extensionNextStep(name, entry),
    });
  const bound =
    entry.clientInstanceId === instanceId ? entry : { ...entry, clientInstanceId: instanceId };
  if (bound !== entry) await input.onInstance?.(instanceId).catch(() => undefined);
  if (!input.controlReady)
    return withReadiness(bound, true, "extension_connected", {
      extensionConnected: true,
      controlReady: false,
    });
  const ready = await input.controlReady(instanceId).catch(() => false);
  if (!ready)
    return withReadiness(bound, true, "extension_connected", {
      extensionConnected: true,
      controlReady: false,
      nextStep: daemonNextStep(name),
    });
  return withReadiness(bound, true, "control_ready", {
    extensionConnected: true,
    controlReady: true,
  });
}
