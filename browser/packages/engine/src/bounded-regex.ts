// User and site regex patterns run in the extension's background worker and in page realms
// with no VM timeout. Keep them bounded and reject nested-quantifier shapes that can backtrack
// catastrophically: at most 500 characters, 64 KB of input, and only linear patterns execute.
// This mirrors @browserkit/site-mapper's bounded-regex guard without node:vm so it bundles in
// Chrome.

export const PATTERN_LIMIT = 500;
export const INPUT_LIMIT = 64 * 1024;
const FLAG_LIMIT = 8;

/** Groups followed by a quantifier and backreferences are what backtrack catastrophically. */
const RISKY = /\)[*+?{]|\\[1-9]|\\k</;

export function isLinearPattern(pattern: string): boolean {
  return !RISKY.test(pattern);
}

/** Throws a clear refusal for an over-long, invalid or non-linear pattern. */
export function validatePattern(pattern: string, label = "regex"): void {
  if (typeof pattern !== "string" || pattern.length > PATTERN_LIMIT)
    throw new Error(`${label} pattern is over ${PATTERN_LIMIT} characters`);
  try {
    new RegExp(pattern);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} needs a valid regex (${message})`, { cause: error });
  }
  if (!isLinearPattern(pattern))
    throw new Error(
      `${label} pattern is too complex (quantified group or backreference); simplify it to a linear pattern`,
    );
}

export function compileBoundedRegex(
  pattern: string,
  flags = "",
  label = "regex",
): RegExp | undefined {
  if (typeof flags !== "string" || flags.length > FLAG_LIMIT) return undefined;
  try {
    validatePattern(pattern, label);
    if (!isLinearPattern(pattern)) return undefined;
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

/** Bounded boolean test: over-long, invalid or risky patterns return false (never match). */
export function boundedTest(pattern: string, text: string, flags = "", label = "regex"): boolean {
  const regex = compileBoundedRegex(pattern, flags, label);
  if (!regex) return false;
  try {
    return regex.test(String(text).slice(0, INPUT_LIMIT));
  } catch {
    return false;
  }
}

/** Bounded exec on a capped input; undefined for an invalid, risky or unmatched pattern. */
export function boundedExec(
  pattern: string,
  text: string,
  flags = "",
  label = "regex",
): string[] | undefined {
  const regex = compileBoundedRegex(pattern, flags, label);
  if (!regex) return undefined;
  try {
    const match = regex.exec(String(text).slice(0, INPUT_LIMIT));
    return match ? Array.from(match) : undefined;
  } catch {
    return undefined;
  }
}
