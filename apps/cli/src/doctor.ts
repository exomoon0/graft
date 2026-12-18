import { has, type Args } from "browserkit/dist/args.js";
import { resolveGraftBlack } from "./black.js";
import type { Command } from "browserkit/dist/usage.js";
import { doctorChecks, formatDoctor, type DoctorFacts } from "./doctor-checks.js";
import { formatDoctorFixes, skippedFix, type DoctorFixAction } from "./doctor-fix.js";
import { stealthChecks } from "./doctor-stealth-checks.js";
import { liveDoctorIo, type DoctorIo } from "./doctor-io.js";
import type { DaemonHost } from "./host.js";

export function doctorCommand(host: DaemonHost): Command {
  return {
    name: "doctor",
    group: "Get started",
    summary: "check that Graft can run",
    help: `Usage: graft doctor [--json] [--stealth] [--fix] [--dry-run]

Checks the daemon health ping, protocol versions, the extension and engine, a normal Chrome
launch (extra Chrome flags are optional), the login task, that data folders are writable, and
raw observed per-site request counters (recent success, 429/error counts and median latency;
facts only, no verdict or action). Graft needs no model configuration: outside agents bring
their own. Each line is ok or fail with the one fix. --json prints the same checks.

--fix also applies the safe repairs those checks diagnose: it creates or tightens the data
folders to mode 700, tightens the owner key to mode 600 (its value never changes), and removes
leftover doctor probe files, then re-checks. It never touches credentials, Chrome flags or the
login service. --fix --dry-run only lists what would change.

--stealth instead opens one hidden tab and reports WebRTC leaks, exit IP vs time zone and
languages, and page tells, one line per check with the exact environment fix. It never spoofs.`,
    run: (args: Args) =>
      runDoctor(has(args, "json"), liveDoctorIo(host), has(args, "stealth"), {
        fix: has(args, "fix"),
        dryRun: has(args, "dry-run"),
      }),
  };
}

export interface DoctorRunOptions {
  fix?: boolean;
  dryRun?: boolean;
}

export async function runDoctor(
  json: boolean,
  io: DoctorIo,
  stealth = false,
  options: DoctorRunOptions = {},
): Promise<number> {
  let checks = stealth
    ? stealthChecks(
        io.stealthFacts
          ? await io.stealthFacts()
          : { error: "Stealth probing is not available in this context." },
      )
    : doctorChecks(await loadFacts(io));
  let fixes: DoctorFixAction[] | undefined;
  if (options.fix) {
    if (stealth) {
      fixes = [
        skippedFix(
          "doctor",
          "fix",
          "--fix applies to the standard checks, not --stealth probing",
          "stealth mode",
        ),
      ];
    } else if (!io.fixDataDirs) {
      fixes = [
        skippedFix("doctor", "fix", "this doctor context cannot repair folders", "no fixer"),
      ];
    } else {
      fixes = await io.fixDataDirs({ dryRun: options.dryRun === true });
      // Re-check after repairing (never after a dry run) so the report shows the fixed state.
      if (options.dryRun !== true) checks = doctorChecks(await loadFacts(io));
    }
  }
  process.stdout.write(formatDoctor(checks, json, fixes, formatDoctorFixes));
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}

async function loadFacts(io: DoctorIo): Promise<DoctorFacts> {
  const [daemon, chromeCommandLines, loginTask, dirs] = await Promise.all([
    io.daemon(),
    io.chromeCommandLines(),
    io.loginTask(),
    io.dataDirs(),
  ]);
  const startError = io.startFailure ? await io.startFailure() : undefined;
  return {
    daemon,
    chromeCommandLines,
    loginTask,
    dirs,
    ...(startError ? { startError } : {}),
    black: resolveGraftBlack() ?? null,
  };
}
