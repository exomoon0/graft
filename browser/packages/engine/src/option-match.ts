// Matching a wanted value against the options a control offers. Reads walk a cascade from strict
// to fuzzy: exact text, normalized (case, spacing, punctuation), folded (diacritics and special
// letters) and stem (plurals and common endings). Writes only accept the strict tiers: a loose
// match or several candidates is returned as the structured `option_unclear` with the candidates
// instead of acting on a guess. The helpers are self-contained so page code embeds them by source.

export type OptionMatchTier = "exact" | "normalized" | "folded" | "stem";

export interface OptionLike {
  value?: unknown;
  label?: unknown;
  text?: unknown;
  name?: unknown;
}

export interface OptionPick<T extends OptionLike = OptionLike> {
  status: "ok" | "option_unclear" | "option_not_found";
  wanted: string;
  option?: T;
  tier?: OptionMatchTier;
  /** Matches for an unclear answer, or every offered option for a miss (capped at limit). */
  options: T[];
}

export interface OptionPickOptions {
  /** Writes refuse loose tiers and any ambiguity; reads accept a unique fuzzy match. */
  write?: boolean;
  mode?: "read" | "write";
  limit?: number;
}

// Kept as functions (not top-level constants) so optionPickSource() can paste them into a page.
export function optionTexts(option: OptionLike | null | undefined): string[] {
  if (option === null || option === undefined) return [];
  if (typeof option !== "object") return [String(option)];
  const out: string[] = [];
  for (const raw of [option.label, option.text, option.value, option.name]) {
    if (raw === undefined || raw === null) continue;
    const text = String(raw);
    if (text.trim() && !out.includes(text)) out.push(text);
  }
  return out;
}

export function optionLabel(option: OptionLike | null | undefined): string {
  if (option === null || option === undefined) return "";
  if (typeof option !== "object") return String(option);
  const texts = optionTexts(option);
  return texts[0] ?? "";
}

export function optionNorm(value: unknown): string {
  const text = String(value === null || value === undefined ? "" : value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['`\u2018\u2019]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return text.replace(/\s+/g, " ");
}

export function optionFold(value: unknown): string {
  const text = String(value === null || value === undefined ? "" : value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\u00df/g, "ss")
    .replace(/[\u00e6\u00c6]/g, "ae")
    .replace(/[\u0153\u0152]/g, "oe")
    .replace(/[\u00f8\u00d8]/g, "o")
    .replace(/[\u0142\u0141]/g, "l")
    .replace(/[\u0111\u0110]/g, "d")
    .replace(/[\u00fe\u00de]/g, "th")
    .replace(/[\u00f0\u00d0]/g, "d");
  return optionNorm(text);
}

export function optionStemWord(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && /(?:ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function optionStem(value: unknown): string {
  return optionFold(value)
    .split(" ")
    .map((word) => optionStemWord(word))
    .filter(Boolean)
    .join(" ");
}

export function optionKeys(value: unknown, tier: OptionMatchTier): string[] {
  if (tier === "exact") return [String(value === null || value === undefined ? "" : value)];
  if (tier === "normalized") return [optionNorm(value)];
  if (tier === "folded") return [optionFold(value)];
  return [optionStem(value)];
}

export function pickOption<T extends OptionLike>(
  options: readonly T[],
  wanted: unknown,
  settings: OptionPickOptions = {},
): OptionPick<T> {
  const want = String(wanted === null || wanted === undefined ? "" : wanted);
  const write = settings.write === true || settings.mode === "write";
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(settings.limit ?? 20)) || 20));
  const tiers: OptionMatchTier[] = ["exact", "normalized", "folded", "stem"];
  const asked = optionKeys(want, "exact")[0] ?? "";
  if (!optionNorm(asked)) {
    return { status: "option_unclear", wanted: want, options: options.slice(0, limit) };
  }
  for (const tier of tiers) {
    const keys = optionKeys(want, tier);
    if (!keys.some(Boolean)) continue;
    const found: T[] = [];
    for (const option of options) {
      if (!option) continue;
      const texts = optionTexts(option);
      if (!texts.length) continue;
      const hit = texts.some((text) =>
        optionKeys(text, tier).some((key) => key !== "" && keys.includes(key)),
      );
      if (hit) found.push(option);
    }
    if (!found.length) continue;
    const only = found[0];
    if (found.length === 1 && only && !(write && (tier === "folded" || tier === "stem")))
      return { status: "ok", wanted: want, option: only, tier, options: found };
    return { status: "option_unclear", wanted: want, tier, options: found.slice(0, limit) };
  }
  return { status: "option_not_found", wanted: want, options: options.slice(0, limit) };
}

/** Source that defines pickOption and its helpers in page code, self-contained. */
export function optionPickSource(): string {
  return [
    optionTexts,
    optionLabel,
    optionNorm,
    optionFold,
    optionStemWord,
    optionStem,
    optionKeys,
    pickOption,
  ]
    .map((fn) => fn.toString())
    .join("\n");
}
