// chrome.userScripts needs Chrome 120+ with Developer mode on, or Chrome 138+ with the
// per-extension "Allow User Scripts" switch; chrome.userScripts.execute needs Chrome 135+.
// These helpers turn a missing/failing API into an actionable diagnosis instead of a silent skip.

export interface UserScriptsDiagnosis {
  available: boolean;
  /** Can `chrome.userScripts.execute` run a one-off script (Chrome 135+)? */
  canExecute: boolean;
  chromeMajor: number | null;
  reason: "ok" | "chrome_too_old" | "api_missing" | "user_scripts_disabled";
  /** Plain recovery text for the user. */
  recovery: string;
}

export const USER_SCRIPTS_EXECUTE_MIN = 135;
export const USER_SCRIPTS_TOGGLE_MIN = 138;

export function chromeMajorFrom(userAgent: string | undefined): number | null {
  const match = /Chrom(?:e|ium)\/(\d+)/.exec(userAgent ?? "");
  return match ? Number(match[1]) : null;
}

export function diagnoseUserScripts(input: {
  chromeMajor: number | null;
  hasApi: boolean;
  hasExecute: boolean;
  getScriptsError?: unknown;
}): UserScriptsDiagnosis {
  const { chromeMajor, hasApi, hasExecute, getScriptsError } = input;
  const base = { chromeMajor, canExecute: false, available: false };
  if (chromeMajor !== null && chromeMajor < USER_SCRIPTS_EXECUTE_MIN)
    return {
      ...base,
      reason: "chrome_too_old",
      recovery: `Chrome ${USER_SCRIPTS_EXECUTE_MIN}+ is required for site scripts (this is Chrome ${chromeMajor}). Update Chrome.`,
    };
  if (!hasApi)
    return {
      ...base,
      reason: "api_missing",
      recovery:
        "chrome.userScripts is not available. Update Chrome, then turn on Allow User Scripts for Graft in chrome://extensions → Graft → Details.",
    };
  if (getScriptsError !== undefined) {
    const toggle = chromeMajor === null || chromeMajor >= USER_SCRIPTS_TOGGLE_MIN;
    return {
      ...base,
      reason: "user_scripts_disabled",
      recovery: toggle
        ? "Turn on Allow User Scripts for Graft in chrome://extensions → Graft → Details, then retry."
        : "Turn on Developer mode in chrome://extensions, then retry.",
    };
  }
  return { ...base, available: true, canExecute: hasExecute, reason: "ok", recovery: "" };
}

export async function userScriptsDiagnosis(): Promise<UserScriptsDiagnosis> {
  const api = (globalThis as { chrome?: typeof chrome }).chrome?.userScripts;
  const major = chromeMajorFrom(globalThis.navigator?.userAgent);
  let error: unknown;
  if (api) {
    try {
      await api.getScripts();
    } catch (caught) {
      error = caught ?? new Error("getScripts failed");
    }
  }
  return diagnoseUserScripts({
    chromeMajor: major,
    hasApi: Boolean(api),
    hasExecute: typeof api?.execute === "function",
    getScriptsError: error,
  });
}
