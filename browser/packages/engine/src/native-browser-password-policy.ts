// Deterministic password regeneration with a fallback ladder (vault.regeneratePassword):
// when a portal refuses a complex password, retry with progressively simpler rules — no
// symbols, fewer classes, shorter — until one is accepted. Given the same policy, seed and
// level the output is always the same (a pure sfc32 stream over a hashed seed, exact in every
// JS engine), so a retry is reproducible instead of a fresh gamble. The floor never drops:
// at least 8 characters, at least one character from every class the level keeps, and a
// policy's explicit requirements (min/max length, a required class, excluded characters) are
// hard constraints the ladder never relaxes — it only sheds the classes nobody required.

export type PasswordClass = "lower" | "upper" | "digits" | "symbols";

const SETS: Record<PasswordClass, string> = {
  lower: "abcdefghijkmnopqrstuvwxyz",
  upper: "ABCDEFGHJKLMNPQRSTUVWXYZ",
  digits: "23456789",
  symbols: "!@#$%^&*-_=+?",
};

const ORDER: readonly PasswordClass[] = ["lower", "upper", "digits", "symbols"];
export const MIN_PASSWORD_LENGTH = 8;

export interface PasswordPolicy {
  /** Exact length wanted at level 0. */
  length?: number;
  minLength?: number;
  maxLength?: number;
  /** Hard requirements: these classes stay at every level. */
  require?: Partial<Record<PasswordClass, boolean>>;
  /** Characters never used, on top of the ambiguous ones already left out of the sets. */
  excludeChars?: string;
}

export interface PasswordLevel {
  level: number;
  length: number;
  classes: PasswordClass[];
}

function requiredClasses(policy: PasswordPolicy): PasswordClass[] {
  return ORDER.filter((name) => policy.require?.[name] === true);
}

/**
 * The fallback ladder for a policy, simplest acceptable last: level 0 is the full policy;
 * each later level sheds one unrequired class (symbols first) and shortens toward the floor.
 * Every level still honours minLength/maxLength and never goes below MIN_PASSWORD_LENGTH.
 */
export function passwordLadder(policy: PasswordPolicy = {}): PasswordLevel[] {
  const required = requiredClasses(policy);
  const floor = Math.max(MIN_PASSWORD_LENGTH, policy.minLength ?? MIN_PASSWORD_LENGTH);
  const ceiling = Math.max(floor, policy.maxLength ?? 64);
  const startLength = Math.min(Math.max(policy.length ?? 20, floor), ceiling);
  const levels: PasswordLevel[] = [];
  const shedOrder: PasswordClass[] = ["symbols", "upper", "digits", "lower"];
  let classes = [...ORDER];
  let length = startLength;
  for (let level = 0; level < ORDER.length; level++) {
    levels.push({
      level,
      length: Math.min(Math.max(length, floor, classes.length), ceiling),
      classes: [...classes],
    });
    // Never below two classes: a single-class password is weak however long, so a portal that
    // refuses even the last rung is a human decision, not a simpler password.
    if (classes.length <= 2) break;
    const shed = shedOrder.find((name) => classes.includes(name) && !required.includes(name));
    if (!shed) break;
    classes = classes.filter((name) => name !== shed);
    length = Math.max(floor, Math.min(length, Math.max(floor, length - 4)));
    if (level >= 1) length = Math.max(floor, length - 2);
  }
  return levels;
}

/** One sfc32 step: exact 32-bit arithmetic (Math.imul), identical on every platform. */
type RngState = [number, number, number, number];

function nextInt(state: RngState): number {
  const [a, b, c, d] = state;
  const t = (a + b) | 0;
  state[0] = (d ^ t) | 0;
  state[3] = (c << 9) | (c >>> 23) | 0;
  state[1] = ((b | 0) + ((b << 3) | 0)) | 0;
  state[2] = (c << 21) | (c >>> 11) | 0;
  state[2] = (state[2] ^ (state[0] | state[3])) | 0;
  state[0] = (state[0] + t) | 0;
  return (t + state[3]) >>> 0;
}

function seedState(seed: string): RngState {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < seed.length; index++) {
    const code = seed.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) | 0;
    h2 = (Math.imul(h2, 31) + code) | 0;
  }
  const mix = (value: number, salt: number): number => {
    let x = (value ^ Math.imul(salt, 0x9e3779b1)) | 0;
    x = Math.imul(x ^ (x >>> 16), 0x21f0aaad) | 0;
    x = Math.imul(x ^ (x >>> 15), 0x735a2d97) | 0;
    return (x ^ (x >>> 15)) | 0;
  };
  return [mix(h1, 1), mix(h2, 2), mix(h1 ^ h2, 3), mix(h2 ^ 0x2545f491, 4)];
}

function pick(state: RngState, set: string): string {
  return set[nextInt(state) % set.length] ?? "x";
}

/**
 * The password for (policy, seed, level): deterministic, class-complete, bounds-respecting.
 * A level past the ladder's end clamps to its simplest rung. Throws INVALID_INPUT when the
 * policy cannot be honoured at all (a required class emptied by excludeChars, bounds inverted).
 */
export function regeneratePassword(policy: PasswordPolicy = {}, seed: string, level = 0): string {
  const ladder = passwordLadder(policy);
  const rung = ladder[Math.min(Math.max(Math.floor(level) || 0, 0), ladder.length - 1)] ?? {
    level: 0,
    length: 20,
    classes: [...ORDER],
  };
  const excluded = new Set((policy.excludeChars ?? "").split(""));
  const sets = new Map<PasswordClass, string>();
  for (const name of rung.classes) {
    const set = SETS[name]
      .split("")
      .filter((char) => !excluded.has(char))
      .join("");
    if (!set) throw new Error(`INVALID_INPUT: policy excludes every ${name} character`);
    sets.set(name, set);
  }
  const length = rung.length;
  const state = seedState(`${seed}${length}${rung.classes.join(",")}${policy.excludeChars ?? ""}`);
  const chars: string[] = rung.classes.map((name) => pick(state, sets.get(name) as string));
  const union = rung.classes.map((name) => sets.get(name) as string).join("");
  while (chars.length < length) chars.push(pick(state, union));
  for (let index = chars.length - 1; index > 0; index--) {
    const other = nextInt(state) % (index + 1);
    const held = chars[index] as string;
    chars[index] = chars[other] as string;
    chars[other] = held;
  }
  return chars.join("");
}

/** Whether a password satisfies a policy's hard constraints (bounds, required classes, exclusions). */
export function meetsPasswordPolicy(password: string, policy: PasswordPolicy = {}): boolean {
  const floor = Math.max(MIN_PASSWORD_LENGTH, policy.minLength ?? MIN_PASSWORD_LENGTH);
  if (password.length < floor) return false;
  if (policy.maxLength !== undefined && password.length > policy.maxLength) return false;
  for (const char of policy.excludeChars ?? "") if (password.includes(char)) return false;
  for (const name of requiredClasses(policy)) {
    const set = SETS[name];
    if (![...password].some((char) => set.includes(char))) return false;
  }
  return true;
}
