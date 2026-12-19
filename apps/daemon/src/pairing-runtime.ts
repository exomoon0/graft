// Wiring for the daemon's P2P pairing runtime: host-side PairingService plus client-side
// PairLinkManager, constructed and started together and stopped together on shutdown.
import type { BrowserControlService } from "./browser-control-service.js";
import { PairLinkManager } from "./pairing-client.js";
import { PairingService } from "./pairing-service.js";

export interface PairingRuntime {
  service: PairingService;
  client: PairLinkManager;
}

export interface PairingRuntimeInput {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  allowedProfiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export function createPairingRuntime(input: PairingRuntimeInput): PairingRuntime {
  const env = input.env ?? process.env;
  const service = new PairingService({
    browser: input.browser,
    directory: input.directory,
    hostName: input.hostName,
    ...(input.allowedProfiles ? { allowedProfiles: input.allowedProfiles } : {}),
    env,
    ...(env.GRAFT_PAIR_BIND ? { bind: env.GRAFT_PAIR_BIND } : {}),
  });
  const client = new PairLinkManager({
    browser: input.browser,
    directory: input.directory,
    hostName: input.hostName,
    ...(input.allowedProfiles ? { allowedProfiles: input.allowedProfiles } : {}),
    env,
  });
  return { service, client };
}

function logUnavailable(what: string, error: unknown): void {
  process.stderr.write(
    `[graft] ${what}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

export async function startPairingRuntime(runtime: PairingRuntime): Promise<void> {
  await runtime.service.start().catch((error: unknown) => {
    logUnavailable("pairing listener unavailable", error);
  });
  await runtime.client.start().catch((error: unknown) => {
    logUnavailable("pairing link unavailable", error);
  });
}

export async function stopPairingRuntime(runtime: PairingRuntime): Promise<void> {
  await runtime.client.stop().catch(() => undefined);
  await runtime.service.stop().catch(() => undefined);
}

/** Builds the daemon's host-side pairing service and client-side link manager together. */
export function createTransportPairing(input: {
  browser: BrowserControlService;
  directory: string;
  hostName: string;
  profiles?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv;
}): PairingRuntime {
  const env = input.env ?? process.env;
  return createPairingRuntime({
    browser: input.browser,
    directory: input.directory,
    hostName: input.hostName,
    ...(input.profiles ? { allowedProfiles: input.profiles } : {}),
    env,
  });
}

/** Shared browser-facing bind: Tailscale opt-in wins, otherwise a named private P2P bind. */
export function resolveSharedBind(
  tailnetBind: string | undefined,
  service: PairingService,
): string | undefined {
  return tailnetBind ?? service.directBind;
}
