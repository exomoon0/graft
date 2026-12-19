// Secret scrubbing for anything Graft hands to another agent (MCP events, task results). A key that
// names a secret loses its value; strings lose tokens, card numbers and one-time codes.

const SECRET_KEY =
  /pass(word|code|phrase)?|secret|token|otp|one[-_ ]?time|2fa|mfa|totp|cookie|authori[sz]ation|api[-_]?key|private[-_]?key|session|cvv|cvc|\bpin\b|ssn|credential/i;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER = /\b(bearer|basic|token)\s+[\w~+/.=-]{8,}/gi;
const KEY_LIKE = /\b(sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA|AIza)[\w-]{12,}/g;
const OTP_PHRASE =
  /\b(code|otp|passcode|pin|verification|one[- ]time)\b([^\d\n]{0,24})(\d{4,8})\b/gi;
const ASSIGNED = /\b(password|passwd|pwd|secret|token|api[-_]?key)\s*[:=]\s*\S+/gi;

export const REDACTED = "<redacted>";

// An exact /approvals inbox URL carries its one-time page token in the fragment on purpose: the
// human-approval error must hand the person a clickable link. Keep that URL intact through the
// secret scrub while every other token assignment is still redacted.
const APPROVALS_LINK = /https?:\/\/[^\s"'<>]*\/approvals#token=[A-Za-z0-9_-]+/g;

/** One string with tokens, card numbers and one-time codes replaced. */
export function scrubSecretText(text: string): string {
  const preserved: string[] = [];
  const withPlaceholders = text.replace(APPROVALS_LINK, (match) => {
    preserved.push(match);
    return `__GRAFT_APPROVALS_LINK_${preserved.length - 1}__`;
  });
  const withoutTokens = withPlaceholders
    .replace(JWT, REDACTED)
    .replace(BEARER, (_match, kind: string) => `${kind} ${REDACTED}`)
    .replace(KEY_LIKE, REDACTED)
    .replace(ASSIGNED, (_match, key: string) => `${key}=${REDACTED}`)
    .replace(OTP_PHRASE, (_match, word: string, gap: string) => `${word}${gap}${REDACTED}`);
  const restored = preserved.reduce(
    (out, url, index) => out.split(`__GRAFT_APPROVALS_LINK_${index}__`).join(url),
    redactCards(withoutTokens),
  );
  return restored;
}

/**
 * Card numbers in one linear scan. The old `\b(?:\d[ -]?){13,19}\b` regex backtracked over every
 * separator position in a long digit run (quadratic on adversarial logs); this visits each
 * character once: a maximal run of digits joined by single spaces or dashes redacts only when it
 * holds 13-19 digits, starts and ends on a word boundary, and passes Luhn.
 */
function redactCards(text: string): string {
  const out: string[] = [];
  let i = 0;
  let plainStart = 0;
  while (i < text.length) {
    if (!isDigit(text[i]) || isWordAt(text, i - 1)) {
      i += 1;
      continue;
    }
    if (plainStart < i) out.push(text.slice(plainStart, i));
    const run = scanDigitRun(text, i);
    out.push(isCardRun(text, run) ? REDACTED : text.slice(i, run.end));
    i = run.end;
    plainStart = run.end;
  }
  if (plainStart < text.length) out.push(text.slice(plainStart));
  return out.join("");
}

/** One maximal run of digits joined by single spaces or dashes, and how many digits it holds. */
function scanDigitRun(
  text: string,
  start: number,
): { start: number; end: number; digitCount: number } {
  let end = start;
  let digitCount = 0;
  while (end < text.length) {
    const ch = text[end];
    if (isDigit(ch)) {
      digitCount += 1;
      end += 1;
    } else if ((ch === " " || ch === "-") && isDigit(text[end + 1] ?? "")) {
      end += 1;
    } else break;
  }
  return { start, end, digitCount };
}

function isCardRun(text: string, run: { start: number; end: number; digitCount: number }): boolean {
  if (run.digitCount < 13 || run.digitCount > 19 || isWordAt(text, run.end)) return false;
  return luhn(text.slice(run.start, run.end).replace(/\D/g, ""));
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWordAt(text: string, index: number): boolean {
  const ch = text[index] ?? "";
  return /[\w]/.test(ch);
}

/** A deep copy with secret-named keys and secret-looking strings redacted. */
export function scrubSecrets<T>(value: T, depth = 0): T {
  if (typeof value === "string") return scrubSecretText(value) as T;
  if (!value || typeof value !== "object" || depth > 20) return value;
  if (Array.isArray(value)) return value.map((item) => scrubSecrets(item, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    out[key] =
      SECRET_KEY.test(key) && item !== null && typeof item !== "object"
        ? REDACTED
        : scrubSecrets(item, depth + 1);
  return out as T;
}

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^[2-6]/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

/** Whether an object key names a secret (cookie, token, password, session, ...). */
export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** Key words that must never travel with a tab hand-off (forms, storage, permissions, scripts). */
const FORBIDDEN_HANDOFF_TOKENS = new Set([
  "form",
  "forms",
  "storage",
  "permission",
  "permissions",
  "script",
  "scripts",
  "autorun",
  "execute",
  "exec",
  "handler",
  "handlers",
  "function",
  "functions",
  "code",
  "codecell",
  "recorded",
  "cookie",
  "cookies",
  "keychain",
  "keyring",
]);

function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Whether a key names a form, storage, permission, script or other forbidden hand-off data. */
export function isForbiddenHandoffKey(key: string): boolean {
  if (isSecretKeyName(key)) return true;
  const tokens = keyTokens(key);
  if (tokens.some((token) => FORBIDDEN_HANDOFF_TOKENS.has(token))) return true;
  for (let index = 0; index < tokens.length - 1; index++)
    if (tokens[index] === "auto" && tokens[index + 1] === "run") return true;
  return false;
}

/** The first object path carrying a secret-named or forbidden hand-off key. */
export function findForbiddenHandoffKeyPath(
  value: unknown,
  path = "payload",
  depth = 0,
): string | undefined {
  if (depth > 40 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const found = findForbiddenHandoffKeyPath(value[index], `${path}[${index}]`, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const here = `${path}.${key}`;
    if (isForbiddenHandoffKey(key)) return here;
    const found = findForbiddenHandoffKeyPath(item, here, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** The first object path whose key names a secret; values are never inspected or returned. */
export function findSecretKeyPath(value: unknown, path = "payload", depth = 0): string | undefined {
  if (depth > 40 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const found = findSecretKeyPath(value[index], `${path}[${index}]`, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const here = `${path}.${key}`;
    if (isSecretKeyName(key)) return here;
    const found = findSecretKeyPath(item, here, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Query parameter names that carry auth, session or signed-URL credentials. */
const SENSITIVE_URL_PARAM =
  /^(?:x-amz-|x-goog-|x-oss-)|token|auth|key|sig|signature|credential|session|password|passwd|secret|expires?|expiry|policy|saml|assertion|jwt|bearer|access|refresh|id_token|client_secret|api[-_]?key|awsaccesskeyid|googleaccessid|^(?:se|sp|sv|st|spr|sr|skoid|sktid|skt|ske|sks|skv)$/i;

/** Whether a URL query parameter is auth/session/signed-URL material and must be stripped. */
export function isSensitiveUrlParam(key: string): boolean {
  return SENSITIVE_URL_PARAM.test(key);
}

/** A sealed-secret handle as the browser engine hands it to agent code. */
export const SEALED_HANDLE = /graft-sealed:[a-z0-9]{12}/;

/**
 * Throws SECRET_EGRESS when a value bound for an outside tool (an MCP server) carries a sealed
 * secret handle or a raw bearer/JWT credential. Ordinary arguments pass untouched.
 */
export function assertNoSealedSecrets(value: unknown, what: string, depth = 0): void {
  if (depth > 40) return;
  if (typeof value === "string") {
    const leak = SEALED_HANDLE.test(value)
      ? "a sealed secret"
      : JWT_ONE.test(value) || BEARER_ONE.test(value)
        ? "a raw credential"
        : undefined;
    if (leak)
      throw new Error(
        `SECRET_EGRESS: ${what} carries ${leak}. Sealed secrets never leave for an outside tool; ` +
          `pass the data the tool needs, not cookies or tokens.`,
      );
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    assertNoSealedSecrets(key, what, depth + 1);
    assertNoSealedSecrets(item, what, depth + 1);
  }
}

const JWT_ONE = /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/;
const BEARER_ONE = /\bBearer\s+[\w~+/.=-]{12,}/;
