// `graft remote doctor <name>`: one redacted health report for a named remote daemon. It checks
// the device identity/token source, endpoint route security and reachability, the connected
// browser profile, the extension/engine, local storage/config hygiene, and warm input round-trip
// latency. Tokens are never printed; errors are scrubbed before reporting.
import { constants } from "node:fs";
import { access, lstat, statfs } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { GraftClient, dataDirectory } from "./client.js";
import {
  evaluateRemoteReadiness,
  normalizeCarryoverAccount,
  normalizeCarryoverSite,
  readCarryoverExclusions,
  readCarryoverPolicies,
  readinessCheckFromReport,
  type CarryoverPolicy,
  type RemoteReadinessReport,
  type RemoteReadinessScope,
} from "./remote-readiness.js";
import {
  readRemotes,
  redactSecrets,
  remotesPath,
  resolveHostTarget,
  tokenSourceOf,
  validateRemoteName,
} from "./remotes.js";

export type RemoteDoctorCheckName =
  "identity" | "route" | "browser" | "extension" | "readiness" | "storage" | "latency";

export interface RemoteDoctorCheck {
  name: RemoteDoctorCheckName;
  status: "ok" | "fail" | "absent";
  detail: string;
  fix: string;
  note?: string;
}

export interface RemoteDoctorLatency {
  samplesMs: number[];
  p50Ms: number;
  p95Ms: number;
  targetMs: number;
  failMs: number;
}

export interface RemoteDoctorReport {
  ok: boolean;
  remote: {
    name: string;
    url?: string;
    tokenSource?: string;
    profiles?: string[];
    profile?: string;
  };
  checks: RemoteDoctorCheck[];
  latency?: RemoteDoctorLatency;
  readiness?: RemoteReadinessReport;
}

export interface RemoteDoctorOptions {
  name: string;
  profile?: string | undefined;
  site?: string | undefined;
  account?: string | undefined;
  dataDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  timeoutMs?: number | undefined;
  samples?: number | undefined;
  now?: (() => number) | undefined;
}

const TOKEN_FIX =
  "Set the token environment variable named by the remote, or re-add it with graft remote add <name> <url> --token-env ENV.";
const ROUTE_FIX = "Use wss:// through Tailscale Serve (or a loopback/Tailscale ws:// endpoint).";
const PROFILE_FIX =
  "Connect Chrome with the Graft extension, or pick a profile from graft browsers --host <name>.";
const EXTENSION_FIX = "Open Chrome with the Graft extension loaded and reload it, then retry.";
const STORAGE_FIX =
  "Make the Graft data directory private and writable (chmod 700), and remotes.json mode 600.";
const LATENCY_FIX = "Check the Tailscale link and reverse proxy, then retry.";

export function remoteRouteCheck(endpoint: string): { ok: boolean; detail: string; note?: string } {
  if (/^pair:\/\//i.test(endpoint.trim()))
    return {
      ok: true,
      detail:
        "paired encrypted P2P tunnel (direct preferred, relay fallback; frames are end-to-end encrypted).",
      note: "Pairing does not use Tailscale; direct/relay capability is disclosed by graft remote pair.",
    };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, detail: "Remote URL is invalid." };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const tailnet = isTailnetHost(host);
  if (url.protocol === "wss:")
    return { ok: true, detail: "wss:// endpoint (TLS at the reverse proxy)." };
  if (url.protocol === "ws:" && loopback)
    return {
      ok: true,
      detail: "ws:// endpoint on loopback (local only).",
      note: "For phone access put Tailscale Serve (HTTPS/WSS) in front of the loopback port.",
    };
  if (url.protocol === "ws:" && tailnet)
    return {
      ok: true,
      detail: "ws:// endpoint on a Tailscale 100.64.0.0/10 address (WireGuard-encrypted).",
      note: "Prefer wss:// via Tailscale Serve when a browser or proxy fronts it.",
    };
  return {
    ok: false,
    detail:
      `Plain ${url.protocol}// to ${host || "an unknown host"} is not a private route; ` +
      "remote credentials must not cross a clear public network.",
  };
}

function isTailnetHost(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

async function storageCheck(
  dataDir: string,
  name: string,
  env: NodeJS.ProcessEnv,
): Promise<RemoteDoctorCheck> {
  const problems: string[] = [];
  const detail: string[] = [];
  try {
    const info = await lstat(dataDir);
    if (info.isSymbolicLink() || !info.isDirectory())
      problems.push("data folder is not a private directory");
    else {
      const mode = info.mode & 0o777;
      if (process.platform !== "win32" && (mode & 0o077) !== 0)
        problems.push(`data folder mode is ${mode.toString(8)} (must be 700)`);
      await access(dataDir, constants.W_OK);
      detail.push("data folder writable");
      const stats = await statfs(dataDir);
      const freeMb = Math.floor((stats.bavail * stats.bsize) / (1024 * 1024));
      detail.push(`${freeMb} MiB free`);
      if (freeMb < 100) problems.push(`only ${freeMb} MiB free (need at least 100)`);
    }
  } catch {
    problems.push("data folder is missing or not writable");
  }
  const configIssue = await configProblem(dataDir, name, env);
  if (configIssue) problems.push(configIssue);
  else detail.push("remotes.json is private");
  if (problems.length)
    return {
      name: "storage",
      status: "fail",
      detail: `${problems.join("; ")}.`,
      fix: STORAGE_FIX,
    };
  return {
    name: "storage",
    status: "ok",
    detail: `Local storage/config healthy: ${detail.join(", ")}.`,
    fix: STORAGE_FIX,
    note: "Remote-host disk health is checked by graft doctor on the host itself.",
  };
}

async function configProblem(
  dataDir: string,
  name: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const path = remotesPath(dataDir);
  let info;
  try {
    info = await lstat(path);
  } catch {
    return `remotes config is missing for remote ${name}`;
  }
  if (info.isSymbolicLink()) return "remotes.json is a symbolic link";
  if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600)
    return `remotes.json mode is ${(info.mode & 0o777).toString(8)} (must be 600)`;
  try {
    const entries = await readRemotes(dataDir);
    if (!entries.some((entry) => entry.name === name))
      return `remote ${name} is not in remotes.json`;
    void env;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "remotes.json is unreadable";
  }
}

function tokenSourceFor(
  dataDir: string,
  name: string,
  env: NodeJS.ProcessEnv,
): Promise<{ url?: string; tokenSource?: string; profiles?: string[]; profile?: string }> {
  return readRemotes(dataDir).then(
    (entries) => {
      const entry = entries.find((candidate) => candidate.name === name);
      return entry
        ? {
            url: entry.url,
            tokenSource: tokenSourceOf(entry, env),
            ...(entry.profiles ? { profiles: [...entry.profiles] } : {}),
            ...(entry.profile ? { profile: entry.profile } : {}),
          }
        : {};
    },
    () => ({}),
  );
}

function latencyStats(samples: number[]): { p50Ms: number; p95Ms: number } {
  const sorted = [...samples].sort((left, right) => left - right);
  const pick = (percentile: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1))] ??
    0;
  return { p50Ms: round(pick(0.5)), p95Ms: round(pick(0.95)) };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

async function measureLatency(
  client: GraftClient,
  samples: number,
  timeoutMs: number,
  now: () => number,
): Promise<RemoteDoctorLatency> {
  await client.ping(timeoutMs);
  const values: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const started = now();
    await client.ping(timeoutMs);
    values.push(round(now() - started));
  }
  const stats = latencyStats(values);
  return { samplesMs: values, ...stats, targetMs: 350, failMs: 2000 };
}

interface DiagnoseState {
  name: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  samples: number;
  timeoutMs: number;
  now: () => number;
  summary: { url?: string; tokenSource?: string; profiles?: string[]; profile?: string };
  storage: RemoteDoctorCheck;
  target?: { endpoint: string; token: string; invite: boolean };
  route?: { ok: boolean; detail: string; note?: string };
  client?: GraftClient;
  connectError?: string;
  fatalError?: string;
  tokenForRedaction?: string;
  latency?: RemoteDoctorLatency;
  profile?: string;
  profileError?: string;
  scope?: RemoteReadinessScope;
  carryoverPolicy?: CarryoverPolicy;
  connectedBrowsers?: { name?: string | undefined; id: string }[];
  health?: Record<string, unknown>;
  readiness?: RemoteReadinessReport;
  readinessRefusal?: string;
}

function profilePolicy(
  name: string,
  summary: DiagnoseState["summary"],
  requestedOption: string | undefined,
): { profile?: string; error?: string } {
  const authorized = summary.profiles ?? [];
  const requested =
    requestedOption ?? summary.profile ?? (authorized.length === 1 ? authorized[0] : undefined);
  const error = profilePolicyError(name, summary, authorized, requestedOption);
  return {
    ...(requested !== undefined ? { profile: requested } : {}),
    ...(error ? { error } : {}),
  };
}

function profilePolicyError(
  name: string,
  summary: DiagnoseState["summary"],
  authorized: readonly string[],
  requestedOption: string | undefined,
): string | undefined {
  if (requestedOption !== undefined && authorized.length && !authorized.includes(requestedOption))
    return (
      `Profile "${requestedOption}" is not authorized for remote "${name}" ` +
      `(authorized: ${authorized.join(", ")}); refusing to fall back to another profile.`
    );
  if (requestedOption === undefined && !summary.profile && authorized.length > 1)
    return (
      `Remote "${name}" authorizes multiple profiles (${authorized.join(", ")}) and has no default; ` +
      `pass --profile <profile> or pin one with graft remote authorize ${name} --profile <profile>.`
    );
  return undefined;
}

async function buildDiagnoseState(options: RemoteDoctorOptions): Promise<DiagnoseState> {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? dataDirectory();
  const name = validateRemoteName(options.name);
  const summary = await tokenSourceFor(dataDir, name, env);
  const policy = profilePolicy(name, summary, options.profile);
  const scope = await readinessScopeOf(options);
  const state: DiagnoseState = {
    name,
    env,
    dataDir,
    samples: Math.max(3, Math.min(20, options.samples ?? 5)),
    timeoutMs: options.timeoutMs ?? 5000,
    now: options.now ?? (() => performance.now()),
    summary,
    storage: await storageCheck(dataDir, name, env),
    ...(policy.profile !== undefined ? { profile: policy.profile } : {}),
    ...(policy.error ? { profileError: policy.error } : {}),
    ...(scope ? { scope } : {}),
  };
  try {
    const target = await resolveHostTarget(name, { dataDir, env });
    state.target = { endpoint: target.endpoint, token: target.token, invite: target.invite };
    state.tokenForRedaction = target.token;
    state.route = remoteRouteCheck(target.endpoint);
  } catch (error) {
    state.fatalError = redactSecrets(messageOf(error), []);
    return state;
  }
  try {
    state.client = await GraftClient.connect({
      endpoint: state.target.endpoint,
      token: state.target.token,
      invite: state.target.invite,
    });
  } catch (error) {
    state.connectError = redactSecrets(messageOf(error), [state.target.token]);
  }
  return state;
}

async function readinessScopeOf(
  options: RemoteDoctorOptions,
): Promise<RemoteReadinessScope | undefined> {
  if (options.site === undefined && options.account === undefined) return undefined;
  if (options.site === undefined || options.account === undefined)
    throw new Error("Readiness needs both --site <hostname> and --account <account>.");
  return {
    site: normalizeCarryoverSite(options.site),
    account: normalizeCarryoverAccount(options.account),
  };
}

async function attachCarryoverPolicy(state: DiagnoseState): Promise<void> {
  if (!state.scope) return;
  const policies = await readCarryoverPolicies(state.dataDir);
  const policy = policies.find(
    (entry) =>
      entry.site === state.scope?.site &&
      entry.account === state.scope?.account &&
      entry.host === state.name &&
      entry.profile === state.profile,
  );
  if (policy) state.carryoverPolicy = policy;
}

async function readHealth(state: DiagnoseState): Promise<Record<string, unknown>> {
  if (!state.client) return {};
  try {
    return await state.client.health(state.timeoutMs);
  } catch (error) {
    return {
      __error: redactSecrets(messageOf(error), [state.tokenForRedaction]),
    };
  }
}

async function latencyCheck(state: DiagnoseState): Promise<RemoteDoctorCheck> {
  const client = state.client;
  if (!client)
    return {
      name: "latency",
      status: "absent",
      detail: "Latency was not measured because the remote connection failed.",
      fix: LATENCY_FIX,
    };
  try {
    const latency = await measureLatency(client, state.samples, state.timeoutMs, state.now);
    state.latency = latency;
    return {
      name: "latency",
      status: latency.p95Ms <= latency.failMs ? "ok" : "fail",
      detail:
        `Warm input round-trip p50 ${latency.p50Ms} ms, p95 ${latency.p95Ms} ms over ` +
        `${state.samples} samples (target under ${latency.targetMs} ms end-to-end).`,
      fix: LATENCY_FIX,
      ...(latency.p95Ms <= latency.targetMs
        ? {}
        : {
            note: `p95 is above the ${latency.targetMs} ms input-to-frame target; inspect the WAN hop.`,
          }),
    };
  } catch (error) {
    return {
      name: "latency",
      status: "fail",
      detail: `Warm round-trip probe failed: ${redactSecrets(messageOf(error), [
        state.tokenForRedaction,
      ])}.`,
      fix: LATENCY_FIX,
    };
  }
}

function identityCheck(state: DiagnoseState): RemoteDoctorCheck {
  if (!state.client)
    return {
      name: "identity",
      status: "fail",
      detail: `Remote "${state.name}" identity check failed: ${state.connectError ?? "connection failed"}.`,
      fix: TOKEN_FIX,
    };
  return {
    name: "identity",
    status: "ok",
    detail:
      `Authenticated remote "${state.name}" with bearer from ` +
      `${state.summary.tokenSource ?? "configured token"}; the bearer was exchanged for a ` +
      "one-time invite and not reused as hello.",
    fix: TOKEN_FIX,
  };
}

function routeCheckOf(state: DiagnoseState): RemoteDoctorCheck {
  const route = state.route;
  if (route?.ok && state.client)
    return {
      name: "route",
      status: "ok",
      detail: route.detail,
      fix: ROUTE_FIX,
      ...(route.note ? { note: route.note } : {}),
    };
  const detail = route?.ok
    ? `Connection to ${state.target?.endpoint} failed: ${state.connectError ?? "unknown error"}.`
    : `${route?.detail ?? "route could not be resolved"}.`;
  return { name: "route", status: "fail", detail, fix: ROUTE_FIX };
}

function connectionChecks(state: DiagnoseState): [RemoteDoctorCheck, RemoteDoctorCheck] {
  return [identityCheck(state), routeCheckOf(state)];
}
async function connectedChecks(state: DiagnoseState): Promise<RemoteDoctorCheck[]> {
  const health = await readHealth(state);
  state.health = health;
  const [identity, route] = connectionChecks(state);
  const browser = await checkBrowsers(state);
  return [
    identity,
    route,
    browser,
    checkExtension(health, state.tokenForRedaction),
    await latencyCheck(state),
  ];
}

function profileIsConnected(state: DiagnoseState, profile: string): boolean {
  return Boolean(
    state.connectedBrowsers?.some(
      (entry) => entry.name === profile || entry.id === profile || entry.id.startsWith(profile),
    ),
  );
}

async function observeReadinessAccount(
  state: DiagnoseState,
  profile: string,
): Promise<import("./remote-readiness.js").ObservedSiteAccountFacts | undefined> {
  if (!state.client || !state.scope) return undefined;
  try {
    const reply = await state.client.siteAccount(
      { site: state.scope.site, account: state.scope.account, profile },
      state.timeoutMs,
    );
    if (reply.ok !== true || !reply.observed || typeof reply.observed !== "object")
      return undefined;
    return reply.observed as import("./remote-readiness.js").ObservedSiteAccountFacts;
  } catch {
    return undefined;
  }
}

function readinessRefusal(state: DiagnoseState): string | undefined {
  if (state.profileError) return state.profileError;
  if (!state.profile)
    return `REMOTE_PROFILE_REQUIRED: readiness needs an explicit --profile for remote "${state.name}".`;
  return undefined;
}

function readinessDestination(
  state: DiagnoseState,
  profile: string,
  hostReachable: boolean,
  profileConnected: boolean,
  observed: import("./remote-readiness.js").ObservedSiteAccountFacts | undefined,
): import("./remote-readiness.js").DestinationFacts {
  return {
    remote: state.name,
    hostReachable,
    profile,
    profileConnected,
    ...(hostReachable
      ? { healthOk: state.health?.extension === true && state.health?.engine === true }
      : {}),
    ...(observed ? { observedAccount: observed } : {}),
    ...(hostReachable
      ? {}
      : { detail: state.connectError ?? state.fatalError ?? "connection failed" }),
  };
}

async function readinessForState(state: DiagnoseState): Promise<void> {
  if (!state.scope) return;
  const refusal = readinessRefusal(state);
  if (refusal) {
    state.readinessRefusal = refusal;
    return;
  }
  const profile = state.profile as string;
  const connected = profileIsConnected(state, profile);
  const healthOk = state.health?.extension === true && state.health?.engine === true;
  const hostReachable = Boolean(state.client);
  const observed = await observeReadinessAccount(state, profile);
  const excludedSites = await readCarryoverExclusions(state.dataDir);
  state.readiness = evaluateRemoteReadiness({
    scope: state.scope,
    destination: readinessDestination(
      state,
      profile,
      hostReachable,
      hostReachable && connected && healthOk,
      observed,
    ),
    policy: state.carryoverPolicy,
    excludedSites,
  });
}

function readinessChecks(state: DiagnoseState): RemoteDoctorCheck[] {
  if (!state.scope) return [];
  if (state.readiness) return [readinessCheckFromReport(state.readiness)];
  return [
    {
      name: "readiness",
      status: "fail",
      detail: `Readiness refused: ${state.readinessRefusal ?? "no authorized profile"}.`,
      fix: "Pass an authorized --profile <profile> (never fall back to another profile), then retry.",
    },
  ];
}

function unresolvedChecks(state: DiagnoseState): RemoteDoctorCheck[] {
  if (!state.fatalError) return [];
  const failure = (entry: RemoteDoctorCheckName, fix: string): RemoteDoctorCheck => ({
    name: entry,
    status: "fail",
    detail: `Remote "${state.name}" could not be resolved: ${state.fatalError}`,
    fix,
  });
  return [
    failure("identity", TOKEN_FIX),
    failure("route", ROUTE_FIX),
    {
      name: "browser",
      status: "absent",
      detail: "Not checked: no remote connection.",
      fix: PROFILE_FIX,
    },
    {
      name: "extension",
      status: "absent",
      detail: "Not checked: no remote connection.",
      fix: EXTENSION_FIX,
    },
    {
      name: "latency",
      status: "absent",
      detail: "Not measured: no remote connection.",
      fix: LATENCY_FIX,
    },
  ];
}

export async function diagnoseRemote(options: RemoteDoctorOptions): Promise<RemoteDoctorReport> {
  const state = await buildDiagnoseState(options);
  await attachCarryoverPolicy(state);
  let checks: RemoteDoctorCheck[];
  try {
    checks = state.fatalError ? unresolvedChecks(state) : await connectedChecks(state);
    await readinessForState(state);
  } finally {
    state.client?.close();
  }
  checks.push(...readinessChecks(state), state.storage);
  const ordered = orderChecks(checks);
  return {
    ok: ordered.every((check) => check.status !== "fail"),
    remote: {
      name: state.name,
      ...(state.summary.url ? { url: state.summary.url } : {}),
      ...(state.summary.tokenSource ? { tokenSource: state.summary.tokenSource } : {}),
      ...(state.summary.profiles ? { profiles: state.summary.profiles } : {}),
      ...(state.profile ? { profile: state.profile } : {}),
    },
    checks: ordered,
    ...(state.latency ? { latency: state.latency } : {}),
    ...(state.readiness ? { readiness: state.readiness } : {}),
  };
}

async function checkBrowsers(state: DiagnoseState): Promise<RemoteDoctorCheck> {
  const client = state.client;
  const profile = state.profile;
  const secret = state.tokenForRedaction;
  const profileError = state.profileError;
  if (profileError)
    return {
      name: "browser",
      status: "fail",
      detail: profileError,
      fix: PROFILE_FIX,
    };
  if (!client)
    return {
      name: "browser",
      status: "absent",
      detail: "Not checked: no remote connection.",
      fix: PROFILE_FIX,
    };
  try {
    const reply = await client.browsers();
    const raw = Array.isArray(reply.browsers) ? (reply.browsers as Record<string, unknown>[]) : [];
    const names = raw.map((entry) => {
      const name = typeof entry.name === "string" && entry.name ? entry.name : undefined;
      const id = typeof entry.clientInstanceId === "string" ? entry.clientInstanceId : "unknown";
      return { name, id };
    });
    state.connectedBrowsers = names;
    if (!names.length)
      return {
        name: "browser",
        status: "fail",
        detail: "The remote daemon is reachable but no Chrome profile is connected.",
        fix: PROFILE_FIX,
      };
    if (profile) {
      const selected = names.find(
        (entry) => entry.name === profile || entry.id === profile || entry.id.startsWith(profile),
      );
      if (!selected)
        return {
          name: "browser",
          status: "fail",
          detail:
            `Pinned profile "${profile}" is not connected on the remote ` +
            `(connected: ${labelsOf(names)}); refusing to fall back to another profile.`,
          fix: PROFILE_FIX,
        };
      return {
        name: "browser",
        status: "ok",
        detail: `Pinned profile "${profile}" is connected (${selected.name ?? selected.id}).`,
        fix: PROFILE_FIX,
      };
    }
    const labels = labelsOf(names);
    return {
      name: "browser",
      status: "ok",
      detail: `${names.length} browser profile(s) connected: ${labels.join(", ")}.`,
      fix: PROFILE_FIX,
    };
  } catch (error) {
    return {
      name: "browser",
      status: "fail",
      detail: `Could not list remote browser profiles: ${redactSecrets(messageOf(error), [secret])}.`,
      fix: PROFILE_FIX,
    };
  }
}

function checkExtension(
  health: Record<string, unknown> | undefined,
  secret: string | undefined,
): RemoteDoctorCheck {
  if (!health)
    return {
      name: "extension",
      status: "fail",
      detail: "The remote health ping did not answer.",
      fix: EXTENSION_FIX,
    };
  if (typeof health.__error === "string")
    return {
      name: "extension",
      status: "fail",
      detail: `The remote health ping failed: ${redactSecrets(health.__error, [secret])}.`,
      fix: EXTENSION_FIX,
    };
  const extension = health.extension === true;
  const engine = health.engine === true;
  if (extension && engine)
    return {
      name: "extension",
      status: "ok",
      detail: "The remote extension and engine answered the health ping.",
      fix: EXTENSION_FIX,
    };
  return {
    name: "extension",
    status: "fail",
    detail: extension
      ? "The remote extension answered but the engine did not finish the health ping."
      : "No remote extension is connected to the daemon.",
    fix: EXTENSION_FIX,
  };
}

const ORDER: RemoteDoctorCheckName[] = [
  "identity",
  "route",
  "browser",
  "extension",
  "readiness",
  "storage",
  "latency",
];

function orderChecks(checks: RemoteDoctorCheck[]): RemoteDoctorCheck[] {
  return [...checks].sort((left, right) => ORDER.indexOf(left.name) - ORDER.indexOf(right.name));
}

function labelsOf(names: { name?: string | undefined; id: string }[]): string[] {
  return names.map((entry) => entry.name ?? entry.id.slice(0, 8));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatRemoteDoctor(report: RemoteDoctorReport, json: boolean): string {
  if (json) return JSON.stringify(report, null, 2) + "\n";
  const head =
    `${report.ok ? "ok" : "fail"} remote ${report.remote.name}` +
    `${report.remote.url ? ` (${report.remote.url})` : ""}: ` +
    `${report.checks.filter((check) => check.status === "ok").length}/${report.checks.length} checks ok.\n`;
  const lines = report.checks.map((check) => {
    const gap = check.status === "absent" ? " " : "";
    const line = `${check.name.padEnd(10)}${check.status.padEnd(6)}${gap}${check.detail}\n`;
    if (check.status === "fail") return `${line}          Fix: ${check.fix}\n`;
    return check.note ? `${line}          ${check.note}\n` : line;
  });
  return head + lines.join("");
}

export async function runRemoteDoctor(
  options: RemoteDoctorOptions & { json?: boolean | undefined },
): Promise<number> {
  const report = await diagnoseRemote(options);
  process.stdout.write(formatRemoteDoctor(report, options.json === true));
  return report.ok ? 0 : 1;
}
