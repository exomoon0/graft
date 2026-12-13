// Person-paced typing: about 130 words a minute, with the small unevenness and the pauses a
// person leaves at word boundaries and punctuation. Sites that score keystroke timing refuse a
// value that arrives as one insertion; this plan gives real keystrokes a believable cadence.
//
// The plan is pure and seedable, so a test (or a replay) gets the same delays every time. Nothing
// here sleeps: humanType in native-browser-human-input.ts walks the plan with the swappable clock.

export const DEFAULT_WPM = 130;

export interface TypingPlanOptions {
  /** Words a minute (default 130). Five characters count as a word. */
  wpm?: number;
  /** Seeds the jitter so a run repeats exactly. */
  seed?: number;
  /** The generator to use; takes precedence over seed. */
  random?: () => number;
}

export interface PacedCharacter {
  char: string;
  /** Wait before this character, in milliseconds. */
  delayMs: number;
  /** How long its key stays down (keyDown to keyUp), triangular 35-85 ms. */
  dwellMs: number;
}

/** Keystroke dwell bounds: a held key reads as 0 ms to timing-based bot checks. */
export const KEY_DWELL_MIN_MS = 35;
export const KEY_DWELL_MAX_MS = 85;

/**
 * One dwell drawn triangularly between the bounds: the average of two uniform draws peaks at
 * the middle instead of clustering at the ends, the way real key holds cluster. `random` is
 * injectable so tests and replays stay deterministic.
 */
export function keystrokeDwellMs(random: () => number = Math.random): number {
  const middle = (random() + random()) / 2;
  return Math.round(KEY_DWELL_MIN_MS + middle * (KEY_DWELL_MAX_MS - KEY_DWELL_MIN_MS));
}

/** A small, fast seeded generator (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function wpmBase(wpm: number): number {
  const rate = Number.isFinite(wpm) && wpm > 0 ? wpm : DEFAULT_WPM;
  // Five typed characters make a word: 60,000 / (wpm × 5) milliseconds each.
  return 60_000 / (rate * 5);
}

function jitter(random: () => number): number {
  // A triangular wobble around the base, never a fixed metronome.
  return 0.7 + (random() + random()) * 0.3;
}

function boundaryPause(previous: string, random: () => number): number {
  if (previous === "\n" || previous === "\r") return 150 + random() * 170;
  if (/[.,;:!?]/.test(previous)) return 70 + random() * 120;
  if (/\s/.test(previous)) return 25 + random() * 45;
  return 0;
}

/** Millisecond gap between two typed characters before punctuation and word pauses. */
export function typeGap(
  previous: string,
  next: string,
  random: () => number = Math.random,
): number {
  const base = 84 * jitter(random);
  // An occasional hesitation, as a person checks the field or reads what they typed.
  const hesitation = random() < 0.05 ? 90 + random() * 180 : 0;
  const capital = /[A-Z]/.test(next) ? random() * 20 : 0;
  return Math.max(8, Math.round(base + boundaryPause(previous, random) + hesitation + capital));
}

/** One character per entry, each with the wait before it. The first character waits a little. */
export function typingPlan(text: string, options: TypingPlanOptions = {}): PacedCharacter[] {
  const random = options.random ?? seededRandom(options.seed ?? 1);
  const base = wpmBase(options.wpm ?? DEFAULT_WPM);
  const scale = base / 84;
  let previous = "";
  const plan: PacedCharacter[] = [];
  for (const char of text) {
    const delay =
      previous === "" ? Math.round(40 + random() * 40) : typeGap(previous, char, random);
    plan.push({
      char,
      delayMs: Math.max(8, Math.round(delay * scale)),
      dwellMs: keystrokeDwellMs(random),
    });
    previous = char;
  }
  return plan;
}

/** Words a minute a plan types at, counting five characters as a word. */
export function planWpm(plan: readonly PacedCharacter[]): number {
  const total = plan.reduce((sum, step) => sum + step.delayMs, 0);
  if (plan.length === 0 || total <= 0) return 0;
  return 60_000 / (total / plan.length) / 5;
}
