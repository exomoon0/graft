/* eslint-disable complexity -- CLI flag mapping, network report merging and host-only seed checks have explicit option branches */
import { has, list, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import { dataDirectory } from "./client.js";
import { SpaceLockedError, SpaceManager, SpaceUsageError, SHARED_SPACE } from "./space-manager.js";
import {
  DEFAULT_GEO_URL,
  DEFAULT_TRACE_URL,
  formatNetworkDoctorReport,
  inspectExitNetwork,
  parseGeoJson,
  parseTrace,
  type ExitNetworkFacts,
} from "./space-doctor.js";
import { collectSpaceHealth, formatSpaceHealth, type SpaceHealthEntry } from "./space-health.js";
import { formatCookieSyncReport } from "./cookies-cmd.js";

// `graft space`: named working lanes. Shared Space (the default) uses the existing signed-in
// Chrome profile and a window/tab-group session lane, guarded by an exclusive SQLite lease with
// TTL/heartbeat. Passing --proxy or --isolated creates/binds a dedicated managed Chrome profile
// underneath through ProfileManager (separate cookies, storage, proxy, timezone and locale).
// `graft space seed` is a thin host-only wrapper over scoped cookie sync and is never an MCP tool.

const SPACE_HELP = `Usage: graft space create <name> [--isolated] [--proxy <url> | --proxy-server <scheme://host:port> | --proxy-pac-url <url>]
         [--timezone <iana>] [--locale <tag>] [--json]
       graft space use [name] [--owner <id>] [--session <name>] [--ttl <seconds>] [--json]
       graft space list [--json]
       graft space stop [name]
       graft space remove <name> [--force]
       graft space health [name] [--json]
       graft space doctor [name] [--timezone <iana>] [--locale <tag>] [--trace-url <url>] [--geo-url <url>]
         [--webrtc-ip <ip[,ip]>] [--dns-leak <true|false|unknown>] [--no-browser] [--json]
       graft space seed <name> [--from-browser <browser>] --source-profile <name>
         --domain <host> [--domain ...] [--json]

Spaces:
  shared     the default Space; it uses your existing signed-in Chrome profile and stores no
             duplicate Chrome profile. \`use\` takes an exclusive SQLite lease (TTL + heartbeat)
             so one worker/agent owns it at a time; releasing, expiry and dead-owner crash
             takeover are clean. Use its returned --session for the tab-group/window lane.
  isolated   created automatically by --proxy or --isolated (or a named Space with those flags);
             \`use\` ensures a dedicated managed Chrome profile named space-<name> underneath
             through the Graft profile manager, with separate cookies/storage and the stored
             proxy routing, timezone (TZ) and locale (--lang).
  stop       releases the Space lease; an isolated Space's managed Chrome is stopped too.
  remove     removes the Space state (and its isolated managed profile folder).
  health     batch overview across Spaces: signed-in / logged-out / blocked / locked plus
             offline, stopped and unknown, from observed browser facts and live leases.
  doctor     exit IP, country/city, offline ASN residential/datacenter/VPN classification,
             timezone/locale match and WebRTC/DNS leak status. Free public sources only
             (Cloudflare trace + ipwho.is), no paid APIs; unsupported/unknown facts are named.
             With a connected browser it probes through that Space's own profile first.
  seed       host-only thin wrapper over scoped cookie sync (\`graft cookies sync\`): copies only
             the requested --domain cookies from a local Chrome profile into an isolated Space's
             stopped managed profile. CLI-only, never an MCP/LLM tool; values are never printed.
             Shared Spaces have no duplicate profile and cannot be seeded.`;

function manager(host?: DaemonHost): SpaceManager {
  void host;
  // A one-shot CLI command exits immediately, so the lease's liveness pid is the process that
  // invoked it (the agent/shell) rather than this short-lived child; the TTL still bounds it.
  const ownerPid = process.ppid && process.ppid > 1 ? process.ppid : process.pid;
  return new SpaceManager({ dataDir: dataDirectory(), ownerPid });
}

function usageError(line: string): SpaceUsageError {
  return new SpaceUsageError(line);
}

function optionalString(args: Args, name: string): string | undefined {
  if (!has(args, name)) return undefined;
  const value = args.flags[name];
  if (typeof value !== "string")
    throw usageError(`--${name} needs a value (see graft space --help).`);
  return value;
}

function positiveSeconds(args: Args, name: string): number | undefined {
  const raw = optionalString(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw usageError(`--${name} must be a positive number of seconds.`);
  return Math.round(value * 1000);
}

function httpUrlFlag(args: Args, name: string, fallback: string): string {
  const raw = optionalString(args, name);
  if (raw === undefined) return fallback;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
    return url.href;
  } catch {
    throw usageError(`--${name} must be an http(s) URL: ${raw}`);
  }
}

function booleanish(raw: string, flagName: string): boolean | undefined {
  const text = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  if (text === "unknown") return undefined;
  throw usageError(`--${flagName} must be true, false or unknown.`);
}

function doctorFlags(args: Args): {
  traceUrl: string;
  geoUrl: string;
  timezone?: string;
  locale?: string;
  webrtcCandidates?: Array<{ type?: string; address?: string }>;
  dnsLeak?: boolean | "unknown";
  noBrowser: boolean;
  json: boolean;
} {
  const timezone = optionalString(args, "timezone");
  const locale = optionalString(args, "locale");
  const webrtcRaw = list(args, "webrtc-ip");
  const webrtcCandidates =
    webrtcRaw.length > 0
      ? webrtcRaw.flatMap((entry) =>
          entry
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
            .map((address) => ({ type: "supplied", address })),
        )
      : undefined;
  let dnsLeak: boolean | "unknown" | undefined;
  if (has(args, "dns-leak")) {
    const value = optionalString(args, "dns-leak");
    dnsLeak = value === undefined ? "unknown" : booleanish(value, "dns-leak");
  }
  return {
    traceUrl: httpUrlFlag(args, "trace-url", DEFAULT_TRACE_URL),
    geoUrl: httpUrlFlag(args, "geo-url", DEFAULT_GEO_URL),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(webrtcCandidates ? { webrtcCandidates } : {}),
    ...(dnsLeak !== undefined ? { dnsLeak } : {}),
    noBrowser: has(args, "no-browser"),
    json: has(args, "json"),
  };
}

/** One browser cell that reads exit/geo through this profile's own route plus WebRTC candidates. */
export function spaceDoctorProbeCell(traceUrl: string, geoUrl: string): string {
  return `
const TRACE = ${JSON.stringify(traceUrl)};
const GEO = ${JSON.stringify(geoUrl)};
const STUN = "stun:stun.l.google.com:19302";
const page = await browser.openTab(TRACE, { newTab: true, present: false, timeoutMs: 20000 });
try {
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  const traceText = await page.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
  const geoText = await page.evaluate((url) => fetch(url, { credentials: "omit" }).then((r) => r.ok ? r.text() : "").catch(() => ""), GEO).catch(() => "");
  const webrtc = await page.evaluate(async (stunUrl) => {
    const out = [];
    let pc; let done = false; let resolve; const gathered = new Promise((r) => { resolve = r; });
    const finish = () => { if (done) return; done = true; try { if (pc) pc.close(); } catch (e) {} resolve(out); };
    try { pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] }); } catch (e) { return []; }
    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate) return;
      const fromString = /(\\d{1,3}(?:\\.\\d{1,3}){3}|[0-9a-f:]{4,})/i.exec(candidate.candidate || "");
      out.push({ type: candidate.type || "", address: candidate.address || (fromString ? fromString[1] : "") });
    };
    pc.onicegatheringstatechange = () => { if (pc && pc.iceGatheringState === "complete") finish(); };
    pc.createDataChannel("graft-space-doctor");
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(finish);
    setTimeout(finish, 5000);
    return await gathered;
  }, STUN).catch(() => []);
  const nav = await page.evaluate(() => ({
    timezone: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || "",
    locale: navigator.language || ""
  })).catch(() => ({}));
  return { traceText, geoText, webrtc: Array.isArray(webrtc) ? webrtc : [], timezone: nav.timezone || "", locale: nav.locale || "" };
} finally {
  await page.close().catch(() => {});
}
`;
}

/** Turns the doctor probe cell result into ExitNetworkFacts (testable without a browser). */
export function parseBrowserDoctorFacts(raw: unknown): ExitNetworkFacts | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const trace = parseTrace(typeof value.traceText === "string" ? value.traceText : "");
  let geo = {};
  if (typeof value.geoText === "string" && value.geoText.trim()) {
    try {
      geo = parseGeoJson(JSON.parse(value.geoText) as unknown);
    } catch {
      geo = {};
    }
  }
  const geoFields = geo as ReturnType<typeof parseGeoJson>;
  const timezone =
    typeof value.timezone === "string" && value.timezone ? value.timezone : geoFields.timezone;
  const locale = typeof value.locale === "string" && value.locale ? value.locale : undefined;
  const candidates = Array.isArray(value.webrtc)
    ? (value.webrtc as Array<{ type?: string; address?: string }>).filter(
        (item) => item && typeof item === "object",
      )
    : undefined;
  const facts: ExitNetworkFacts = {
    ...((trace.ip ?? geoFields.ip) ? { exitIp: trace.ip ?? geoFields.ip } : {}),
    ...((trace.country ?? geoFields.country)
      ? { country: (trace.country ?? geoFields.country) as string }
      : {}),
    ...(geoFields.city ? { city: geoFields.city } : {}),
    ...(geoFields.region ? { region: geoFields.region } : {}),
    ...(geoFields.asn ? { asn: geoFields.asn } : {}),
    ...(geoFields.asnOrg ? { asnOrg: geoFields.asnOrg } : {}),
    ...(timezone ? { timezone } : {}),
    ...(locale ? { locale } : {}),
    ...(candidates ? { webrtcCandidates: candidates } : {}),
    sources: ["browser-probe"],
  };
  if (!facts.exitIp && !facts.country && !facts.asn && !timezone)
    return { ...facts, errors: ["browser probe returned no usable network facts"] };
  return facts;
}

async function browserDoctorFacts(
  host: DaemonHost,
  selector: string | undefined,
  traceUrl: string,
  geoUrl: string,
): Promise<ExitNetworkFacts | undefined> {
  try {
    const connected = await host.browsers();
    if (typeof connected.error === "string" && connected.error) return undefined;
    const browsers = Array.isArray(connected.browsers)
      ? (connected.browsers as Array<{ clientInstanceId: string; name?: string }>)
      : [];
    if (browsers.length === 0) return undefined;
    if (
      selector &&
      !browsers.some(
        (browser) =>
          browser.name === selector ||
          browser.clientInstanceId === selector ||
          browser.clientInstanceId.startsWith(selector),
      )
    )
      return undefined;
    const raw = await host.runInBrowser(spaceDoctorProbeCell(traceUrl, geoUrl), {
      session: "space-doctor",
      timeoutMs: 35_000,
      ...(selector ? { browser: selector } : {}),
    });
    return parseBrowserDoctorFacts(raw);
  } catch {
    return undefined;
  }
}

function mergeDoctorFacts(
  base: ExitNetworkFacts | undefined,
  overrides: {
    timezone?: string;
    locale?: string;
    webrtcCandidates?: Array<{ type?: string; address?: string }>;
    dnsLeak?: boolean | "unknown";
  },
): ExitNetworkFacts | undefined {
  if (
    !base &&
    !overrides.timezone &&
    !overrides.locale &&
    !overrides.webrtcCandidates &&
    overrides.dnsLeak === undefined
  )
    return undefined;
  return {
    ...(base ?? {}),
    ...(overrides.timezone !== undefined ? { timezone: overrides.timezone } : {}),
    ...(overrides.locale !== undefined ? { locale: overrides.locale } : {}),
    ...(overrides.webrtcCandidates !== undefined
      ? { webrtcCandidates: overrides.webrtcCandidates }
      : {}),
    ...(overrides.dnsLeak !== undefined ? { dnsLeak: overrides.dnsLeak } : {}),
  };
}

async function runDoctorFor(
  host: DaemonHost,
  args: Args,
  spaceName: string | undefined,
): Promise<number> {
  const flags = doctorFlags(args);
  let spaceTimezone: string | undefined;
  let spaceLocale: string | undefined;
  let profileSelector: string | undefined;
  if (spaceName !== undefined) {
    const managerInstance = manager(host);
    const space = await managerInstance.get(spaceName);
    if (!space) throw new Error(`No Space named ${spaceName}. See: graft space list`);
    spaceTimezone = space.timezone;
    spaceLocale = space.locale;
    profileSelector = space.kind === "isolated" ? space.profile : undefined;
  }
  let browserFacts: ExitNetworkFacts | undefined;
  if (!flags.noBrowser) {
    browserFacts = await browserDoctorFacts(host, profileSelector, flags.traceUrl, flags.geoUrl);
  }
  if (browserFacts) {
    const fallbackZone = browserFacts.timezone ?? workspaceDefaultTimezone();
    browserFacts = {
      ...browserFacts,
      ...(fallbackZone !== undefined ? { timezone: fallbackZone } : {}),
    };
  }
  const facts = mergeDoctorFacts(browserFacts, {
    ...(flags.timezone !== undefined
      ? { timezone: flags.timezone }
      : spaceTimezone !== undefined
        ? { timezone: spaceTimezone }
        : {}),
    ...(flags.locale !== undefined
      ? { locale: flags.locale }
      : spaceLocale !== undefined
        ? { locale: spaceLocale }
        : {}),
    ...(flags.webrtcCandidates !== undefined ? { webrtcCandidates: flags.webrtcCandidates } : {}),
    ...(flags.dnsLeak !== undefined ? { dnsLeak: flags.dnsLeak } : {}),
  });
  const report = await inspectExitNetwork({
    traceUrl: flags.traceUrl,
    geoUrl: flags.geoUrl,
    ...(facts ? { facts } : {}),
    skipFetch: Boolean(browserFacts),
  });
  if (flags.json) {
    printJson({
      ok: true,
      ...(spaceName !== undefined ? { space: spaceName } : {}),
      browserProbe: Boolean(browserFacts),
      ...report,
    });
  } else {
    const title =
      spaceName !== undefined
        ? `Space "${spaceName}" network check${browserFacts ? " (via Space browser)" : ""}:`
        : `Proxy check${browserFacts ? " (via browser)" : ""}:`;
    out(formatNetworkDoctorReport(report, title));
  }
  return 0;
}

function workspaceDefaultTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function formatSpaceUse(result: Awaited<ReturnType<SpaceManager["use"]>>): string {
  const expires = new Date(result.lease.expiresAt).toISOString();
  if (result.space.kind === "isolated") {
    const entry = result.profileEntry as
      { readiness?: string; pid?: number; port?: number } | undefined;
    const ready = entry?.readiness ? ` (${entry.readiness})` : "";
    return (
      `Using isolated Space "${result.space.name}" -> managed profile ${result.profile}${ready}. ` +
      `Run browser work with --browser ${result.profile} --session ${result.session}; ` +
      `lease owner ${result.lease.owner}, expires ${expires}${result.renewed ? " (renewed)" : result.takeover ? " (took over stale lease)" : ""}.`
    );
  }
  return (
    `Using Shared Space "${result.space.name}" with your existing signed-in Chrome profile ` +
    `(no duplicate profile). Run browser work with --session ${result.session}; ` +
    `lease owner ${result.lease.owner}, expires ${expires}${result.renewed ? " (renewed)" : result.takeover ? " (took over stale lease)" : ""}.`
  );
}

async function createAction(args: Args): Promise<number> {
  const name = args.positional[1];
  if (!name)
    throw usageError("Usage: graft space create <name> [--isolated] [--proxy <url>] [--json]");
  const proxy = optionalString(args, "proxy");
  const proxyServer = optionalString(args, "proxy-server");
  const proxyPacUrl = optionalString(args, "proxy-pac-url");
  const timezone = optionalString(args, "timezone");
  const locale = optionalString(args, "locale");
  const spaceManager = manager();
  const space = await spaceManager.create(name, {
    ...(has(args, "isolated") ? { isolated: true } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    ...(proxyServer !== undefined ? { proxyServer } : {}),
    ...(proxyPacUrl !== undefined ? { proxyPacUrl } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(locale !== undefined ? { locale } : {}),
  });
  if (has(args, "json")) printJson({ space });
  else if (space.kind === "isolated")
    out(
      `Space ${space.name} ready (isolated) -> managed profile ${space.profile}. Use it: graft space use ${space.name}`,
    );
  else
    out(
      `Space ${space.name} ready (shared: uses your existing signed-in Chrome profile; no duplicate profile). Use it: graft space use ${space.name}`,
    );
  return 0;
}

async function useAction(args: Args): Promise<number> {
  const name = args.positional[1] ?? SHARED_SPACE;
  const owner = optionalString(args, "owner");
  const session = optionalString(args, "session");
  const ttlMs = positiveSeconds(args, "ttl");
  const result = await manager().use(name, {
    owner: owner ?? `cli-${process.pid}`,
    ...(session !== undefined ? { session } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
  if (has(args, "json")) printJson(result);
  else out(formatSpaceUse(result));
  return 0;
}

async function listAction(args: Args): Promise<number> {
  const spaces = await manager().list();
  if (has(args, "json")) {
    printJson({ spaces });
    return 0;
  }
  if (spaces.length === 0) {
    out("No Spaces. Create one: graft space create work --isolated");
    return 0;
  }
  for (const space of spaces) {
    const kind = space.kind.padEnd(8);
    const lock = space.lock
      ? `locked by ${space.lock.owner} (${space.lock.session}) until ${new Date(space.lock.expiresAt).toISOString()}`
      : "unlocked";
    const profile = space.profile ? ` profile ${space.profile}` : "";
    const proxy = space.proxyServer ?? space.proxyPacUrl ?? "";
    out(
      `${space.name.padEnd(16)} ${kind} ${lock}${profile}${proxy ? ` proxy ${proxy}` : ""}` +
        `${space.timezone ? ` tz ${space.timezone}` : ""}${space.locale ? ` locale ${space.locale}` : ""}`,
    );
  }
  return 0;
}

async function stopAction(args: Args): Promise<number> {
  const name = args.positional[1] ?? SHARED_SPACE;
  const result = await manager().stop(name);
  if (has(args, "json")) printJson(result);
  else
    out(
      `Stopped Space ${result.name}${result.lockCleared ? " (lease released)" : " (no active lease)"}` +
        `${result.stoppedProfile ? "; its managed Chrome profile was stopped" : ""}.`,
    );
  return 0;
}

async function removeAction(args: Args): Promise<number> {
  const name = args.positional[1];
  if (!name) throw usageError("Usage: graft space remove <name> [--force]");
  const result = await manager().remove(name, { force: has(args, "force") });
  if (has(args, "json")) printJson(result);
  else
    out(`Removed Space ${result.name}${result.profile ? " and its managed profile folder" : ""}.`);
  return 0;
}

async function healthAction(host: DaemonHost, args: Args): Promise<number> {
  const name = args.positional[1];
  const entries: SpaceHealthEntry[] = await collectSpaceHealth(host, manager(host), {
    ...(name ? { name } : {}),
  });
  if (has(args, "json")) printJson({ spaces: entries });
  else out(formatSpaceHealth(entries));
  return 0;
}

async function seedAction(host: DaemonHost, args: Args): Promise<number> {
  if (host.remoteLabel)
    throw new Error(
      `EXECUTION_LOCATION_UNSUPPORTED: graft space seed is host-only and cannot run against --host ${host.remoteLabel}; run it on that host instead.`,
    );
  const name = args.positional[1];
  if (!name)
    throw usageError(
      "Usage: graft space seed <name> --from-browser <browser> --source-profile <name> --domain <host> [--domain ...] [--json]",
    );
  const space = await manager(host).get(name);
  if (!space)
    throw new Error(
      `No Space named ${name}. Create it first: graft space create ${name} --isolated`,
    );
  if (space.kind !== "isolated" || !space.profile)
    throw new Error(
      `Space ${space.name} is Shared and uses your existing signed-in Chrome profile (no duplicate profile to seed). Create an isolated Space to seed cookies into it.`,
    );
  const sourceProfile =
    optionalString(args, "source-profile") ?? optionalString(args, "from-profile");
  const domains = list(args, "domain");
  if (!sourceProfile || domains.length === 0)
    throw usageError(
      "Usage: graft space seed <name> [--from-browser <browser>] --source-profile <name> --domain <host> [--domain ...] [--json]",
    );
  const browser =
    optionalString(args, "from-browser") ??
    optionalString(args, "source-browser") ??
    optionalString(args, "browser") ??
    "chrome";
  const { syncChromeCookies } = await import("./cookie-sync.js");
  const report = await syncChromeCookies({
    browser,
    sourceProfile,
    domains,
    to: space.profile,
  });
  if (has(args, "json")) printJson(report);
  else out(formatCookieSyncReport(report));
  return 0;
}

async function space(host: DaemonHost, args: Args): Promise<number> {
  const action = args.positional[0] ?? "";
  if (action === "create") return createAction(args);
  if (action === "use") return useAction(args);
  if (action === "list") return listAction(args);
  if (action === "stop") return stopAction(args);
  if (action === "remove") return removeAction(args);
  if (action === "health") return healthAction(host, args);
  if (action === "doctor") {
    const name = args.positional[1] ?? SHARED_SPACE;
    return runDoctorFor(host, args, name);
  }
  if (action === "seed") return seedAction(host, args);
  throw usageError(
    "Usage: graft space create|use|list|stop|remove|health|doctor|seed ... (run graft space --help)",
  );
}

export function spaceCommands(host: DaemonHost): Command[] {
  return [
    {
      name: "space",
      group: "Control",
      summary: "named working lanes over your signed-in Chrome or an isolated managed profile",
      help: SPACE_HELP,
      run: (args) => space(host, args),
    },
    {
      name: "proxy",
      group: "Control",
      summary: "check the current exit IP, ASN quality, geo match and leak status",
      help: `Usage: graft proxy check [--timezone <iana>] [--locale <tag>] [--trace-url <url>] [--geo-url <url>]
         [--webrtc-ip <ip[,ip]>] [--dns-leak <true|false|unknown>] [--no-browser] [--json]

Checks the network path you are using now: exit IP, country/city, offline ASN classification
(residential, datacenter, VPN or unknown), timezone/locale match, and WebRTC/DNS leak status.
Only free public sources are used (Cloudflare trace + ipwho.is); no paid APIs. Facts that could
not be observed are reported as unknown/unsupported. If a browser is connected, the probe runs
through that profile first; otherwise the shell route is used.`,
      run: async (args) => {
        const action = args.positional[0] ?? "check";
        if (action !== "check") throw usageError("Usage: graft proxy check [--json]");
        return runDoctorFor(host, args, undefined);
      },
    },
  ];
}

export { SpaceLockedError };
