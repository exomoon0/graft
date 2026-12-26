import {
  CARRYOVER_POLICIES,
  DOMAIN_PACE_MAX_MS,
  HANDOFF_MODES,
  IDLE_TAB_MINUTES,
  PARK_IDLE_MINUTES,
  PERMISSION_MODES,
  PRIVATE_NETWORK_PORT_LIMIT,
  TAB_MODES,
  normalizeCarryoverExcludePattern,
} from "@graft/protocol";
import type { GraftClient } from "./client.js";

// `graft settings`: read or change Graft's agent settings in the connected Chrome and the
// daemon-owned carryover/domain-pacing settings. Screen recorders (Graft Recorder) switch the
// extension flags on for a recording and restore them after; keep the names.
const BOOLEAN_KEYS = [
  "agentInFront",
  "hideAgentCursor",
  "recordAgentTabs",
  "humanLikeInput",
  "passwordManagerAutofill",
  "webAuthenticationProxy",
  "backgroundMode",
  "handoffNotifications",
  "overlaySweeper",
  "implicitFeedGuard",
  "adBlock",
  "notificationEvents",
  "privateNetwork",
] as const;

const EXTENSION_KEYS = new Set<string>([
  ...BOOLEAN_KEYS,
  "permissionMode",
  "tabMode",
  "handoffMode",
  "idleTabMinutes",
  "parkIdleMinutes",
  "privateNetworkPorts",
]);
const DAEMON_KEYS = new Set<string>(["carryoverPolicy", "carryoverExcludeSites", "domainPaceMs"]);

export const settingsUsage = `  settings [get] [--json|--human]           the agent and daemon settings
  settings set key=value ... [--json|--human]
      permissionMode=read-only|guard|full-access       (default guard)
      carryoverPolicy=ask|allow|off                    (default ask)
      carryoverExcludeSites=domain,*.domain,...        (default empty; protected sites stay excluded)
      privateNetwork=true|false                        (default false)
      privateNetworkPorts=3000,5173,8080               (default 3000,5173,8080)
      backgroundMode=true|false                        (default true)
      handoffMode=${HANDOFF_MODES.join("|")}       (default notify)
      handoffNotifications=true|false                  (default true; privacy-safe desktop notice)
      tabMode=${TAB_MODES.join("|")}
      idleTabMinutes=0|10|15|30|60                     (default 15)
      parkIdleMinutes=0|5|10|15|30                     (default 0)
      overlaySweeper=true|false                        (default false)
      implicitFeedGuard=true|false                     (default false)
      adBlock=true|false                               (default true; local ads/tracking blocker)
      notificationEvents=true|false                    (default false)
      domainPaceMs=0..${DOMAIN_PACE_MAX_MS}                            (default 250)
      agentInFront=true|false hideAgentCursor=true|false
      recordAgentTabs=true|false humanLikeInput=true|false
      passwordManagerAutofill=true|false webAuthenticationProxy=true|false
tabMode is shared-group by default: new agent tabs open inactive in your existing window in the one shared Graft tab group. per-agent-group gives each session its own group in that window; separate-window puts new tabs in their own unfocused window; ungrouped leaves them ungrouped in your window (same as tabGroups off).
carryoverPolicy ask requires human approval of the exact carryover scope in /approvals (single-use signed grant); allow mints a scoped daemon grant for non-excluded sites; off refuses carryover. carryoverExcludeSites is a comma-separated list of domains or *.domain patterns. Sensitive bank, payment and password-manager sites stay protected even when allow, and carryover cookies never touch the agent, model or disk.
privateNetwork protects local and private addresses; privateNetworkPorts lists loopback ports exempt from the shield. backgroundMode avoids stealing focus. handoffMode notify (default) keeps tabs in the background and shows the pending count on the Graft icon, a compact popup list (safe origin, agent/task, plain reason; Open tab / Resume / Dismiss) and an optional privacy-safe desktop notification; focus is the explicit opt-in that brings a hand-off tab to the front; quiet is for unattended runs and returns a structured blocker without interrupting anyone. handoffNotifications turns the desktop notification off while keeping the badge and popup list. idleTabMinutes closes untouched agent tabs; parkIdleMinutes frees memory without closing them (0 disables either). overlaySweeper is an opt-in blocked-action retry for dismissible overlays. implicitFeedGuard and notificationEvents are opt-in. adBlock defaults on and applies cached standard ads and tracking filter rules (network blocking, exceptions, cosmetic hiding, local replacements) on Graft-driven tabs; --no-ad-block or GRAFT_AD_BLOCK=0 turns it off for a run. domainPaceMs paces same-domain opens (0 disables pacing).
humanLikeInput is off by default (faster); set it true, or GRAFT_HUMAN_INPUT=1, for a stealth run.
passwordManagerAutofill lets Graft click the first suggestion in your own password-manager menu on a sign-in form and suppresses Chrome's own dropdown while doing so, when Chrome lets Graft attach while the menu is open; if the menu blocks attach, click it yourself or use Chrome's saved logins. Off unless you turn it on.
webAuthenticationProxy opts in to relaying remote WebAuthn/passkey requests to a connected local Graft client via Chrome's WebAuthn proxy. Off unless you turn it on. Blocked sites stay on graft block.`;

export const settingsHelp = `Usage: graft settings [get] [--json|--human]
       graft settings set key=value ... [--json|--human]

${settingsUsage}`;

type Json = Record<string, unknown>;

export async function settingsCommand(
  client: GraftClient,
  rest: string[],
  options: { human?: boolean } = {},
): Promise<number> {
  const [action = "get", ...pairs] = rest;
  if (action !== "get" && action !== "set") throw new Error(settingsUsage);
  const set = action === "set" ? parsePairs(pairs) : { extension: {}, daemon: {} };
  const extension = Object.keys(set.extension).length ? set.extension : undefined;
  const daemon = Object.keys(set.daemon).length ? set.daemon : undefined;
  return (await sendSettings(client, extension, daemon, Boolean(options.human))) ? 0 : 1;
}

async function sendSettings(
  client: GraftClient,
  extension: Json | undefined,
  daemon: Json | undefined,
  human: boolean,
): Promise<boolean> {
  let result: { browsers: Json[]; daemon?: Json };
  if (typeof client.settingsResult === "function") {
    result = await client.settingsResult(extension, daemon);
  } else {
    const browsers = await client.settings(extension);
    result = {
      browsers: Array.isArray(browsers) ? (browsers as Json[]) : [],
      ...(daemon ? { daemon } : {}),
    };
  }
  const browsers = result.browsers ?? [];
  const daemonSettings = result.daemon;
  let output: unknown;
  if (!browsers.length) {
    if (!daemonSettings) {
      process.stderr.write("No connected Chrome has Graft loaded.\n");
      return false;
    }
    process.stderr.write("No connected Chrome has Graft loaded; showing daemon settings only.\n");
    output = daemonSettings;
  } else {
    const merged = (browser: Json): Json => ({ ...browser, ...(daemonSettings ?? {}) });
    output =
      browsers.length === 1
        ? merged(browsers[0] ?? {})
        : browsers.map((browser) => merged(browser));
  }
  printOutput(output, human);
  return true;
}

function printOutput(value: unknown, human: boolean): void {
  if (!human) {
    process.stdout.write(JSON.stringify(value, null, 2));
    process.stdout.write("\n");
    return;
  }
  process.stdout.write(formatHuman(value));
}

function formatHuman(value: unknown): string {
  if (Array.isArray(value)) {
    const blocks: string[] = [];
    value.forEach((item, index) => {
      blocks.push(`Browser ${index + 1}:`);
      blocks.push(formatHumanObject(item));
    });
    return blocks.join("\n") + "\n";
  }
  if (value && typeof value === "object") return formatHumanObject(value);
  return `${String(value)}\n`;
}

function formatHumanObject(value: unknown): string {
  if (!value || typeof value !== "object") return `${String(value)}\n`;
  return (
    Object.entries(value as Record<string, unknown>)
      .map(
        ([key, item]) =>
          `  ${key}: ${typeof item === "object" ? JSON.stringify(item) : String(item)}`,
      )
      .join("\n") + "\n"
  );
}

function parsePairs(pairs: string[]): { extension: Json; daemon: Json } {
  if (!pairs.length) throw new Error(settingsUsage);
  const extension: Json = {};
  const daemon: Json = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    const key = index >= 0 ? pair.slice(0, index) : pair;
    const value = index >= 0 ? pair.slice(index + 1) : "";
    const parsed = parsePair(key, value, pair);
    if (DAEMON_KEYS.has(key)) daemon[key] = parsed;
    else if (EXTENSION_KEYS.has(key)) extension[key] = parsed;
    else throw new Error(`Unknown setting ${pair}\n${settingsUsage}`);
  }
  return { extension, daemon };
}

const ENUM_CHOICES: Record<string, readonly string[]> = {
  permissionMode: PERMISSION_MODES,
  tabMode: TAB_MODES,
  handoffMode: HANDOFF_MODES,
  carryoverPolicy: CARRYOVER_POLICIES,
};
const NUMBER_CHOICES: Record<string, readonly number[]> = {
  idleTabMinutes: IDLE_TAB_MINUTES,
  parkIdleMinutes: PARK_IDLE_MINUTES,
};
const SPECIAL_PARSERS: Record<string, (value: string, pair: string) => unknown> = {
  domainPaceMs: (value) => parseDomainPaceMs(value),
  privateNetworkPorts: (value, pair) => parsePorts(value, pair),
  carryoverExcludeSites: (value) => parseExcludeSites(value),
};

function parsePair(key: string, value: string, pair: string): unknown {
  if (key === "agentTabView")
    throw new Error(
      `Unknown setting ${pair}: agentTabView was removed; agent tabs are always live thumbnails and tabs are controlled with tabMode.\n${settingsUsage}`,
    );
  if ((BOOLEAN_KEYS as readonly string[]).includes(key)) return parseBoolean(key, value, pair);
  const enumChoices = ENUM_CHOICES[key];
  if (enumChoices) return parseEnum(key, value, enumChoices);
  const numberChoices = NUMBER_CHOICES[key];
  if (numberChoices) return parseChoice(key, value, numberChoices);
  const parser = SPECIAL_PARSERS[key];
  if (parser) return parser(value, pair);
  throw new Error(`Unknown setting ${pair}\n${settingsUsage}`);
}

function parseBoolean(key: string, value: string, pair: string): boolean {
  if (value === "true" || value === "false") return value === "true";
  throw new Error(`Invalid ${pair}: ${key} takes true or false\n${settingsUsage}`);
}

function parseEnum(key: string, value: string, choices: readonly string[]): string {
  if (choices.includes(value)) return value;
  throw new Error(
    `Unknown ${key} ${value}: ${key} takes one of ${choices.join(", ")}\n${settingsUsage}`,
  );
}

function parseChoice(key: string, value: string, choices: readonly number[]): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !choices.includes(number))
    throw new Error(
      `Invalid ${key} ${value}: ${key} takes one of ${choices.join(", ")}\n${settingsUsage}`,
    );
  return number;
}

function parseDomainPaceMs(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) > DOMAIN_PACE_MAX_MS)
    throw new Error(
      `Invalid domainPaceMs ${value}: use a whole number from 0 to ${DOMAIN_PACE_MAX_MS}\n${settingsUsage}`,
    );
  return Number(value);
}

function parsePorts(value: string, pair: string): number[] {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const ports: number[] = [];
  for (const part of parts) {
    const port = Number(part);
    if (!/^\d+$/.test(part) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error(
        `Invalid ${pair}: privateNetworkPorts takes ports 1..65535\n${settingsUsage}`,
      );
    if (!ports.includes(port)) ports.push(port);
  }
  if (ports.length > PRIVATE_NETWORK_PORT_LIMIT)
    throw new Error(
      `privateNetworkPorts takes at most ${PRIVATE_NETWORK_PORT_LIMIT} distinct ports`,
    );
  return ports;
}

function parseExcludeSites(value: string): string[] {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const sites: string[] = [];
  for (const part of parts) {
    const normalized = normalizeCarryoverExcludePattern(part);
    if (!normalized)
      throw new Error(
        `Invalid carryoverExcludeSites entry "${part}": use a domain or *.domain pattern\n${settingsUsage}`,
      );
    if (!sites.includes(normalized)) sites.push(normalized);
  }
  return sites;
}
