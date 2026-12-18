// Observed browser identity for agents: the daemon's host name and the real profile name a
// connected browser is known by (browser-names.json or a managed profile). Never invents a label
// and never carries a secret. An unnamed profile reports profileName: null.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hostIdentity } from "./host-identity.js";

export interface ObservedBrowserIdentity {
  hostName: string;
  profileName: string | null;
  clientInstanceId: string;
  browserRunId?: string;
}

interface ManagedProfileEntry {
  name?: unknown;
  clientInstanceId?: unknown;
}

async function assignedBrowserName(
  directory: string,
  clientInstanceId: string,
): Promise<string | undefined> {
  try {
    const names = JSON.parse(
      await readFile(join(directory, "browser-names.json"), "utf8"),
    ) as Record<string, unknown>;
    const value = names[clientInstanceId];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function managedProfileName(
  directory: string,
  clientInstanceId: string,
  assignedName: string | undefined,
): Promise<string | undefined> {
  let parsed: { profiles?: Record<string, ManagedProfileEntry> };
  try {
    parsed = JSON.parse(await readFile(join(directory, "profiles.json"), "utf8")) as {
      profiles?: Record<string, ManagedProfileEntry>;
    };
  } catch {
    return undefined;
  }
  const profiles = parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {};
  const entries = Object.values(profiles);
  const direct = entries.find(
    (entry) =>
      typeof entry?.clientInstanceId === "string" && entry.clientInstanceId === clientInstanceId,
  );
  if (direct && typeof direct.name === "string" && direct.name.trim()) return direct.name.trim();
  if (assignedName) {
    const byName = profiles[assignedName];
    if (byName && typeof byName.name === "string" && byName.name.trim()) return byName.name.trim();
    const named = entries.find(
      (entry) => typeof entry?.name === "string" && entry.name.trim() === assignedName,
    );
    if (named) return assignedName;
  }
  return undefined;
}

/** The observed host/profile identity of one connected browser (profileName null when unnamed). */
export async function observedBrowserIdentity(
  directory: string | undefined,
  clientInstanceId: string,
  hostName: string = hostIdentity(),
): Promise<ObservedBrowserIdentity> {
  let profileName: string | null = null;
  if (directory) {
    const assigned = await assignedBrowserName(directory, clientInstanceId);
    if (assigned) profileName = assigned.slice(0, 80);
    else
      profileName =
        (await managedProfileName(directory, clientInstanceId, assigned))?.slice(0, 80) ?? null;
  }
  return { hostName, profileName, clientInstanceId };
}

/** Observed identity for each connected id (given the inventory's browserRunId lookup). */
export async function observeBrowserIdentities(
  directory: string | undefined,
  ids: readonly string[],
  browserRunIdOf: (clientInstanceId: string) => string | undefined,
): Promise<ObservedBrowserIdentity[]> {
  return Promise.all(
    ids.map(async (clientInstanceId) => {
      const identity = await observedBrowserIdentity(directory, clientInstanceId);
      const browserRunId = browserRunIdOf(clientInstanceId);
      return { ...identity, ...(browserRunId ? { browserRunId } : {}) };
    }),
  );
}

/** browserInfo reply for the connected browsers a chat may use (the same shape in every host). */
export function browserInfoReply(
  directory: string | undefined,
  ids: readonly string[],
  browserRunIdOf: (clientInstanceId: string) => string | undefined,
): Promise<string> {
  return observeBrowserIdentities(directory, ids, browserRunIdOf).then((browsers) =>
    JSON.stringify({ clientInstanceIds: ids, browsers }),
  );
}

/** Connection metadata stamped onto a browser_code run for its realm. */
export async function connectionFor(
  directory: string | undefined,
  clientInstanceId: string,
): Promise<{ hostName: string; profileName: string | null }> {
  const observed = await observedBrowserIdentity(directory, clientInstanceId);
  return { hostName: observed.hostName, profileName: observed.profileName };
}
