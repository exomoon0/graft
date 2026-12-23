import { randomUUID } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSION, type ProtocolVersion } from "@graft/protocol";

// One health check for doctor and the supervisor. The daemon's event loop asks the extension;
// the engine answers on its next turn, so a stuck loop cannot look healthy. Two seconds.
export const HEALTH_BUDGET_MS = 2000;
export const HEALTH_REQUEST_KIND = "browser.host.health";
export const HEALTH_RESULT_KIND = "browser.host.result";
export const SUPERVISOR_HEALTH_KIND = "supervisor.health";
export const SUPERVISOR_HEALTH_RESULT_KIND = "supervisor.health.result";

export interface SiteHealthCounter {
  site: string;
  samples: number;
  successCount: number;
  rateLimitCount: number;
  errorCount: number;
  medianLatencyMs: number;
  blockedCount?: number;
}

export interface AdBlockTelemetry {
  blocked: number;
  sessions: { session: string; blocked: number }[];
  sites: { site: string; blockedCount: number }[];
}

export interface HealthReport {
  ok: boolean;
  daemon: true;
  extension: boolean;
  userScripts?: boolean;
  siteAccess?: boolean;
  engine: boolean;
  /** Running extension's reported build; null = answered but reports none; absent = unknown. */
  extensionBuild?: string | null;
  protocolVersion: ProtocolVersion;
  engineProtocol?: ProtocolVersion;
  ms: number;
  cdpFailures?: { label: string; count: number }[];
  siteHealth?: SiteHealthCounter[];
  adBlock?: AdBlockTelemetry;
}

interface HostResult {
  kind: string;
  requestId: string;
  ok?: unknown;
  result?: unknown;
}

/** Sends one ping; a returned object identifies who answered (for the reported-build lookup). */
type Send = (body: Record<string, unknown>) => boolean | object;
type ReportedBuild = (answeredBy: object) => string | null | undefined;

/** Pending engine replies, keyed by the request the daemon just sent. */
export class HealthPings {
  private readonly pending = new Map<string, (reply: HostResult) => void>();

  ping(
    send: Send,
    budgetMs = HEALTH_BUDGET_MS,
    reportedBuild?: ReportedBuild,
  ): Promise<HealthReport> {
    const requestId = randomUUID();
    const nonce = randomUUID();
    const started = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      let answeredBy: object | undefined;
      const finish = (report: HealthReport): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(requestId);
        const build = report.extension && answeredBy ? reportedBuild?.(answeredBy) : undefined;
        resolve(build === undefined ? report : { ...report, extensionBuild: build });
      };
      const timer = setTimeout(() => finish(miss(started)), budgetMs);
      this.pending.set(requestId, (reply) => finish(fromReply(reply, nonce, started)));
      const sent = send(healthRequest(requestId, nonce));
      if (!sent) finish(miss(started));
      else if (typeof sent === "object") answeredBy = sent;
    });
  }

  /** True when this is an engine reply, so the executor socket is not closed as unknown. */
  handleReply(candidate: unknown): boolean {
    if (!isHostResult(candidate)) return false;
    this.pending.get(candidate.requestId)?.(candidate);
    return true;
  }
}

export function isSupervisorHealthLine(line: string): boolean {
  return decodeLine(line)?.kind === SUPERVISOR_HEALTH_KIND;
}

export function supervisorHealthLine(report: HealthReport): string {
  return Buffer.from(
    JSON.stringify({ kind: SUPERVISOR_HEALTH_RESULT_KIND, ...report }),
    "utf8",
  ).toString("base64");
}

function healthRequest(requestId: string, nonce: string): Record<string, unknown> {
  return {
    kind: HEALTH_REQUEST_KIND,
    action: "health",
    requestId,
    nonce,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
  };
}

function fromReply(message: HostResult, nonce: string, started: number): HealthReport {
  const result = message.result as
    | {
        nonce?: unknown;
        userScripts?: unknown;
        siteAccess?: unknown;
        protocolVersion?: unknown;
        cdpFailures?: unknown;
        siteHealth?: unknown;
        adBlock?: unknown;
      }
    | undefined;
  const engineProtocol = versionOf(result?.protocolVersion);
  const engine = message.ok === true && result?.nonce === nonce && engineProtocol !== undefined;
  const cdpFailures = failuresOf(result?.cdpFailures);
  const siteHealth = siteHealthOf(result?.siteHealth);
  const adBlock = adBlockOf(result?.adBlock);
  return withOptional(
    {
      ok: engine,
      ...accessFields(engine ? result : undefined),
      daemon: true,
      extension: true,
      engine,
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      ...(engine && engineProtocol ? { engineProtocol } : {}),
      ...(cdpFailures ? { cdpFailures } : {}),
      ms: elapsed(started),
    },
    { siteHealth, adBlock },
  );
}

function withOptional(
  report: HealthReport,
  extra: {
    siteHealth?: SiteHealthCounter[] | undefined;
    adBlock?: AdBlockTelemetry | undefined;
  },
): HealthReport {
  if (extra.siteHealth) report.siteHealth = extra.siteHealth;
  if (extra.adBlock) report.adBlock = extra.adBlock;
  return report;
}

function failuresOf(value: unknown): { label: string; count: number }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.flatMap((item) => {
    const row = item as { label?: unknown; count?: unknown };
    return typeof row.label === "string" && typeof row.count === "number"
      ? [{ label: row.label, count: row.count }]
      : [];
  });
  return rows.length > 0 ? rows.slice(0, 50) : undefined;
}

function siteHealthOf(value: unknown): SiteHealthCounter[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.flatMap((item) => {
    const row = item as Record<string, unknown>;
    if (!row || typeof row.site !== "string" || !row.site.trim()) return [];
    const samples = numberField(row.samples);
    const successCount = numberField(row.successCount);
    const rateLimitCount = numberField(row.rateLimitCount);
    const errorCount = numberField(row.errorCount);
    const medianLatencyMs = numberField(row.medianLatencyMs);
    if (
      samples === undefined ||
      successCount === undefined ||
      rateLimitCount === undefined ||
      errorCount === undefined ||
      medianLatencyMs === undefined
    )
      return [];
    const blockedCount = numberField(row.blockedCount);
    return [
      {
        site: row.site.slice(0, 200),
        samples,
        successCount,
        rateLimitCount,
        errorCount,
        medianLatencyMs,
        ...(blockedCount !== undefined ? { blockedCount } : {}),
      },
    ];
  });
  return rows.slice(0, 100);
}

function adBlockOf(value: unknown): AdBlockTelemetry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const blocked = numberField(record.blocked);
  if (blocked === undefined) return undefined;
  const sessions = Array.isArray(record.sessions)
    ? record.sessions.flatMap((item) => {
        const row = item as Record<string, unknown>;
        const count = numberField(row?.blocked);
        return typeof row?.session === "string" && count !== undefined
          ? [{ session: row.session.slice(0, 200), blocked: count }]
          : [];
      })
    : [];
  const sites = Array.isArray(record.sites)
    ? record.sites.flatMap((item) => {
        const row = item as Record<string, unknown>;
        const count = numberField(row?.blockedCount);
        return typeof row?.site === "string" && count !== undefined
          ? [{ site: row.site.slice(0, 200), blockedCount: count }]
          : [];
      })
    : [];
  return { blocked, sessions: sessions.slice(0, 100), sites: sites.slice(0, 100) };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function miss(started: number): HealthReport {
  return {
    ok: false,
    daemon: true,
    extension: false,
    engine: false,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    ms: elapsed(started),
  };
}

function versionOf(value: unknown): ProtocolVersion | undefined {
  const version = value as { major?: unknown; minor?: unknown } | undefined;
  if (!version || typeof version.major !== "number" || typeof version.minor !== "number")
    return undefined;
  return { major: version.major, minor: version.minor };
}

function isHostResult(candidate: unknown): candidate is HostResult {
  const message = candidate as Partial<HostResult> | null;
  return message?.kind === HEALTH_RESULT_KIND && typeof message.requestId === "string";
}

function decodeLine(line: string): { kind?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(line, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as { kind?: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

function elapsed(started: number): number {
  return Math.max(0, Date.now() - started);
}

function accessFields(result?: {
  userScripts?: unknown;
  siteAccess?: unknown;
}): Pick<HealthReport, "userScripts" | "siteAccess"> {
  return {
    ...(typeof result?.userScripts === "boolean" ? { userScripts: result.userScripts } : {}),
    ...(typeof result?.siteAccess === "boolean" ? { siteAccess: result.siteAccess } : {}),
  };
}
