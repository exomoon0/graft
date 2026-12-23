import type { SiteHealthCounter } from "./site-health-lines.js";
import {
  EXTENSION_BUILD_MISMATCH_MESSAGE,
  SUPPORTED_PROTOCOL_VERSION,
  extensionBuildMismatch,
  chromeFlagsFor,
  chromeRelaunchCommand,
  missingChromeFlags,
  type ProtocolVersion,
} from "@graft/protocol";

export { CHROME_FLAGS } from "@graft/protocol";

const OPEN_GRAFT = "Open Chrome with Graft loaded so the daemon starts.";
const UPDATE =
  "Update Graft so the command, the daemon and the extension are the same build, then reload the extension.";
const RELOAD = "Reload the Graft extension in chrome://extensions.";
const OPEN_EXTENSION =
  "Run `graft setup --again`, then restart Chrome with the Graft extension loaded (in chrome://extensions: turn on Developer mode, click Load unpacked and choose Graft's folder).";
const TASK_FIX =
  process.platform === "win32"
    ? "Reinstall the Graft login task (Graft-Core-Login) so the daemon starts at logon."
    : process.platform === "darwin"
      ? "Start the Graft LaunchAgent (com.graft.daemon), or reinstall it so the daemon starts at login."
      : "Start the Graft user service (systemctl --user start graft-daemon), or reinstall it so the daemon starts at login.";
const SUPERVISOR_NAME =
  process.platform === "win32"
    ? "Login task Graft-Core-Login"
    : process.platform === "darwin"
      ? "LaunchAgent com.graft.daemon"
      : "User service graft-daemon";
/** The exact command to relaunch Chrome with, so a normal install can fix the flags check. */
export function chromeFlagsCommand(
  platform: NodeJS.Platform = process.platform,
  flags?: readonly string[],
): string {
  return chromeRelaunchCommand(platform, flags);
}

const optionalBanner =
  'If Chrome’s "Graft started debugging this browser" banner gets in your way, you can relaunch Chrome with --silent-debugger-extension-api or pin a Chrome shortcut with it.';

export type CheckName =
  | "daemon"
  | "protocol"
  | "extension"
  | "flags"
  | "supervisor"
  | "data"
  | "sites"
  // `graft doctor --stealth` reports these three, one line each, with the exact fix.
  | "webrtc"
  | "geo"
  | "tells";

export interface Check {
  browserAccess?: ReturnType<typeof browserAccess>;
  userScripts?: boolean;
  name: CheckName;
  status: "ok" | "fail" | "absent";
  detail: string;
  fix: string;
  /** Printed under an ok line too: optional advice worth acting on. */
  note?: string;
  /** Raw observed counters when this is the `sites` line; structured for --json. */
  siteHealth?: SiteHealthCounter[];
}

/** What the health ping reported. Absent when the daemon never answered. */
export interface HealthView {
  ok: boolean;
  extension: boolean;
  userScripts?: boolean;
  siteAccess?: boolean;
  engine: boolean;
  protocolVersion: ProtocolVersion;
  engineProtocol?: ProtocolVersion;
  /** Running extension's reported build; null = connected but reports none; absent = unknown. */
  extensionBuild?: string | null;
  /** The daemon's installed extension build, when known. */
  installedExtensionBuild?: string;
  cdpFailures?: { label: string; count: number }[];
  siteHealth?: SiteHealthCounter[];
}

export interface DataDir {
  name: string;
  path: string;
  writable: boolean;
  /** Set when the folder is owned by someone else, or reached through an unsafe parent. */
  trustError?: string;
  trustFix?: string;
  /** Permission bits (& 0o777) before any repair; absent when the folder does not exist yet. */
  mode?: number;
}

/** The shape `graft doctor --fix` reports; kept structural so checks stay decoupled. */
export interface DoctorFixActionLike {
  name: string;
  action: string;
  detail: string;
  applied: boolean;
  skipped?: string;
}

export interface DoctorFacts {
  daemon: HealthView | undefined;
  chromeCommandLines: string[];
  loginTask: boolean;
  dirs: DataDir[];
  /** The OS the relaunch command is written for; defaults to this one. */
  platform?: NodeJS.Platform;
  /** Set when the daemon is down and the supervisor remembered why the last start failed. */
  startError?: string;
}

export function doctorChecks(facts: DoctorFacts): Check[] {
  return [
    daemonCheck(facts.daemon, facts.startError),
    protocolCheck(facts.daemon),
    accessCheck(facts.daemon),
    flagsCheck(facts.chromeCommandLines, facts.platform ?? process.platform),
    facts.loginTask
      ? line("supervisor", "ok", `${SUPERVISOR_NAME} is running.`, TASK_FIX)
      : line("supervisor", "fail", `${SUPERVISOR_NAME} is not running.`, TASK_FIX),
    dataCheck(facts.dirs),
    sitesCheck(facts.daemon),
  ];
}

export function formatDoctor(
  checks: Check[],
  json: boolean,
  fixes?: readonly DoctorFixActionLike[],
  formatFixes?: (fixes: readonly DoctorFixActionLike[]) => string,
): string {
  if (json) {
    const ok = checks.every((check) => check.status !== "fail");
    return JSON.stringify({ ok, checks, ...(fixes ? { fixes } : {}) }, null, 2) + "\n";
  }
  const lines = checks.map(formatLine).join("");
  return fixes && formatFixes ? lines + formatFixes(fixes) : lines;
}

function daemonCheck(report: HealthView | undefined, startError?: string): Check {
  if (!report) return line("daemon", "fail", daemonDidNotAnswer(startError), OPEN_GRAFT);
  return line(
    "daemon",
    "ok",
    "The daemon answered the health ping." + failureText(report),
    OPEN_GRAFT,
  );
}

function daemonDidNotAnswer(startError: string | undefined): string {
  if (!startError) return "The daemon did not answer.";
  return `The daemon did not answer. Last start failed: ${startError}`;
}

function failureText(report: HealthView): string {
  const rows = report.cdpFailures ?? [];
  if (rows.length === 0) return "";
  return " CDP failures: " + rows.map((row) => `${row.label} ${row.count}`).join(", ");
}

function protocolCheck(report: HealthView | undefined): Check {
  const expected = SUPPORTED_PROTOCOL_VERSION;
  const label = versionText(expected);
  if (!report)
    return line("protocol", "fail", "The daemon did not report a protocol version.", OPEN_GRAFT);
  if (!sameVersion(report.protocolVersion, expected))
    return line(
      "protocol",
      "fail",
      `Daemon protocol ${versionText(report.protocolVersion)} does not match ${label}.`,
      UPDATE,
    );
  if (report.engineProtocol && !sameVersion(report.engineProtocol, expected))
    return line(
      "protocol",
      "fail",
      `Engine protocol ${versionText(report.engineProtocol)} does not match ${label}.`,
      UPDATE,
    );
  return line("protocol", "ok", `Protocol ${label} matches.`, UPDATE);
}

function extensionCheck(report: HealthView | undefined): Check {
  if (extensionBuildMismatch(report?.extensionBuild, report?.installedExtensionBuild))
    return line(
      "extension",
      "fail",
      `${EXTENSION_BUILD_MISMATCH_MESSAGE}. The loaded extension is older or different from the daemon.`,
      RELOAD,
    );
  if (report?.engine)
    return line(
      "extension",
      "ok",
      "The extension and the engine answered the health ping.",
      RELOAD,
    );
  if (report?.extension)
    return line(
      "extension",
      "fail",
      "The extension answered, but the engine did not finish the health ping.",
      RELOAD,
    );
  return line("extension", "fail", "No extension is connected to the daemon.", OPEN_EXTENSION);
}

function flagsCheck(lines: string[], platform: NodeJS.Platform): Check {
  const missing = missingChromeFlags(lines, chromeFlagsFor(platform));
  return line(
    "flags",
    "ok",
    missing.length
      ? `No Chrome flags required. ${optionalBanner}`
      : "No Chrome flags required. The optional debugger-banner flag is already enabled.",
    optionalBanner,
  );
}

function dataCheck(dirs: DataDir[]): Check {
  const untrusted = dirs.find((dir) => dir.trustError);
  if (untrusted?.trustError)
    return line("data", "fail", untrusted.trustError, untrusted.trustFix ?? untrusted.trustError);
  const blocked = dirs.filter((dir) => !dir.writable);
  if (!blocked.length)
    return line(
      "data",
      "ok",
      "Data folders are writable.",
      "Make the Graft data folders writable.",
    );
  const listed = blocked.map((dir) => `${dir.name} (${dir.path})`).join("; ");
  const paths = blocked.map((dir) => dir.path).join(", ");
  return line("data", "fail", `${listed} is not writable.`, `Make this folder writable: ${paths}.`);
}

function siteHealthRows(rows: readonly SiteHealthCounter[]): string {
  const shown = rows
    .slice(0, 10)
    .map(
      (row) =>
        `${row.site}: success ${row.successCount}, 429 ${row.rateLimitCount}, ` +
        `errors ${row.errorCount}, median ${row.medianLatencyMs}ms (samples ${row.samples})` +
        (row.blockedCount ? `, ad-blocked ${row.blockedCount}` : ""),
    );
  if (rows.length > 10) shown.push(`+${rows.length - 10} more`);
  return shown.join("; ");
}

function sitesCheck(report: HealthView | undefined): Check {
  const fix = "Site counters appear after browser.fetch or page.request calls.";
  if (!report) return line("sites", "ok", "no daemon health answer; no site counters.", fix);
  const rows = report.siteHealth ?? [];
  if (rows.length === 0) return line("sites", "ok", "no site observations yet.", fix);
  return {
    ...line("sites", "ok", siteHealthRows(rows), fix),
    siteHealth: rows,
  };
}

function formatLine(check: Check): string {
  const gap = check.status === "absent" ? " " : "";
  const head = `${check.name.padEnd(12)}${check.status.padEnd(6)}${gap}${check.detail}\n`;
  if (check.status === "fail") return `${head}            Fix: ${check.fix}\n`;
  return check.note ? `${head}            ${check.note}\n` : head;
}

function line(
  name: CheckName,
  status: "ok" | "fail" | "absent",
  detail: string,
  fix: string,
): Check {
  return { name, status, detail, fix };
}

function sameVersion(version: ProtocolVersion, expected: ProtocolVersion): boolean {
  return version.major === expected.major && version.minor === expected.minor;
}

function versionText(version: ProtocolVersion): string {
  return `${version.major}.${version.minor}`;
}

/** Optional Boost scripting permission is independent of browser attachment. */
export function browserAccess(
  report?: { extension?: unknown; engine?: unknown; siteAccess?: unknown },
  connected = false,
): "attached" | "grant_required" | "available" | "endpoint_required" {
  if (report?.siteAccess === false) return "grant_required";
  if (report?.engine === true) return "attached";
  if (report?.extension === true || connected) return "available";
  return "endpoint_required";
}

function accessCheck(report?: HealthView): Check {
  const check = extensionCheck(report);
  const access = browserAccess(report);
  const scripts = report?.userScripts;
  const status =
    scripts === undefined
      ? "unknown"
      : scripts
        ? "enabled"
        : "disabled (enable in chrome://extensions under Graft Details for JS Boosts)";
  const grant = access === "grant_required" ? " Check Site access in Graft Details." : "";
  return {
    ...check,
    browserAccess: access,
    ...(scripts === undefined ? {} : { userScripts: scripts }),
    detail: `${check.detail} Browser access: ${access}.${grant} Allow User Scripts: ${status}.`,
  };
}
