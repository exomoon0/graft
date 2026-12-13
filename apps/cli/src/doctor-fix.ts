// `graft doctor --fix`: the safe, reversible repairs for problems the standard checks already
// diagnose — data-directory permissions (0700, created when missing), owner-key permissions
// (0600, tightened only; a key is never rotated, replaced or deleted), and stale doctor probe
// files. Everything else (model sign-in, Chrome flags, the login service, a down daemon) is
// left reported-only: fixing those needs the user's own action, not a chmod. Every fix is
// idempotent, and `--fix --dry-run` plans without changing anything.

export interface DoctorFixAction {
  name: string;
  action: string;
  detail: string;
  applied: boolean;
  /** Why the action was not taken (dry run, unsafe target, or not applicable). */
  skipped?: string;
}

export interface DoctorFixOptions {
  dryRun?: boolean;
}

export function formatDoctorFixes(fixes: readonly DoctorFixAction[]): string {
  return fixes
    .map((fix) => {
      const state = fix.applied ? "fixed" : fix.skipped ? `skipped (${fix.skipped})` : "no change";
      return `fix         ${fix.name} ${fix.action}: ${fix.detail} [${state}]\n`;
    })
    .join("");
}

export function skippedFix(
  name: string,
  action: string,
  detail: string,
  why: string,
): DoctorFixAction {
  return { name, action, detail, applied: false, skipped: why };
}
