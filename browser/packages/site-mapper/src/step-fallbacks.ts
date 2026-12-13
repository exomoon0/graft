// A steps way keeps, per step, a role and name, a CSS path and the visible text. Replay tries the
// exact role and name, then the same role with a normalized name (case, spacing, punctuation,
// plurals), then the same role with most of the same words, and only when one control matches.
// It never acts when the match is a different control.

export interface FallbackTarget {
  role?: string;
  name?: string;
  css?: string;
  text?: string;
}

export interface PageControl {
  role?: string;
  name?: string;
  css?: string;
  text?: string;
}

export interface ControlMatch {
  control: PageControl;
  /** True when the name differs from the saved one (a fallback matched). */
  adapted: boolean;
}

/** Share of words two names must have in common for a renamed control to count. */
const OVERLAP = 0.6;

export function matchControl(
  target: FallbackTarget,
  controls: readonly PageControl[],
): PageControl | undefined {
  return resolveControl(target, controls)?.control;
}

export function resolveControl(
  target: FallbackTarget,
  controls: readonly PageControl[],
): ControlMatch | undefined {
  const resolved = resolveControlDetailed(target, controls);
  return resolved?.control ?? undefined;
}

export interface ControlResolution {
  control?: ControlMatch;
  /** Every control the winning tier matched, when more than one did: never a guess. */
  ambiguous?: PageControl[];
  /** Which tier matched: the saved identity, a normalized name, or a word overlap. */
  tier?: "exact" | "normalized" | "words";
}

/**
 * Like resolveControl, but says when the best tier matched several controls. Replay of a write
 * must refuse that ambiguity instead of picking one: `matchControl` keeps its old silence for
 * reads and settings steps.
 */
export function resolveControlDetailed(
  target: FallbackTarget,
  controls: readonly PageControl[],
): ControlResolution | undefined {
  const exact = exactMatches(target, controls);
  const exactOne = exact.length === 1 ? exact[0] : undefined;
  if (exactOne) return { control: { control: exactOne, adapted: false }, tier: "exact" };
  if (exact.length > 1) return { ambiguous: exact, tier: "exact" };
  if (!target.role || !target.name) return undefined;
  const sameRole = controls.filter((control) => same(control.role, target.role));
  const wanted = normalize(target.name);
  const byNormal = sameRole.filter((control) => normalize(control.name) === wanted);
  const normalOne = byNormal.length === 1 ? byNormal[0] : undefined;
  if (normalOne) return { control: { control: normalOne, adapted: true }, tier: "normalized" };
  if (byNormal.length > 1) return { ambiguous: byNormal, tier: "normalized" };
  const byWords = sameRole.filter((control) => overlap(control.name, target.name) >= OVERLAP);
  const wordsOne = byWords.length === 1 ? byWords[0] : undefined;
  if (wordsOne) return { control: { control: wordsOne, adapted: true }, tier: "words" };
  if (byWords.length > 1) return { ambiguous: byWords, tier: "words" };
  return undefined;
}

function exactMatches(target: FallbackTarget, controls: readonly PageControl[]): PageControl[] {
  if (target.role && target.name) {
    const hits = controls.filter(
      (control) => same(control.role, target.role) && same(control.name, target.name),
    );
    if (hits.length) return hits;
  }
  if (target.css) {
    const hits = controls.filter(
      (control) => control.css === target.css && nameAgrees(target, control),
    );
    if (hits.length) return hits;
  }
  if (!target.text) return [];
  return controls.filter(
    (control) => same(control.text, target.text) || same(control.name, target.text),
  );
}

/** The three controls nearest the saved target, for a drift message. */
export function closestControls(
  target: FallbackTarget,
  controls: readonly PageControl[],
): PageControl[] {
  const name = target.name ?? target.text ?? "";
  return controls
    .filter((control) => control.name)
    .map((control) => ({
      control,
      score: overlap(control.name, name) + (same(control.role, target.role) ? 0.5 : 0),
    }))
    .sort((left, right) => right.score - left.score)
    .slice(0, 3)
    .map((item) => item.control);
}

function nameAgrees(target: FallbackTarget, control: PageControl): boolean {
  if (!target.name) return true;
  return same(control.name, target.name) || same(control.text, target.name);
}

function same(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function words(value: string | undefined): string[] {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(singular);
}

function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function normalize(value: string | undefined): string {
  return words(value).join(" ");
}

/** Shared words over the longer name's word count. */
function overlap(left: string | undefined, right: string | undefined): number {
  const a = new Set(words(left));
  const b = new Set(words(right));
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.max(a.size, b.size);
}
