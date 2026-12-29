// Sensitivity classification, secret:<n> placeholder masking, and stable landmark helpers
// for Teach by Doing capture sessions. Raw secret values are never placed into returned
// gestures, exchanges, bindings, or exports.

import { isSessionSecretHeader } from "./session-headers.js";
import { SECRET_QUERY_PARAM } from "./request-words.js";

export type SensitivePauseReason = "password" | "mfa" | "payment";

export interface TeachFieldMeta {
  name?: string;
  id?: string;
  label?: string;
  placeholder?: string;
  inputType?: string;
  autocomplete?: string;
  tag?: string;
}

export interface PageLandmark {
  selector?: string;
  role?: string;
  name?: string;
  testId?: string;
  ariaLabel?: string;
  id?: string;
  formAction?: string;
  signature: string;
}

export const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-access-token",
  "x-session-token",
  "x-client-transaction-id",
]);

const PASSWORD_RE = /\b(?:password|passwd|passcode|pwd|current-password|new-password)\b/i;
const MFA_RE =
  /\b(?:one[-_ ]?time[-_ ]?code|otp|mfa|2fa|totp|authenticator|verification[-_ ]?code|security[-_ ]?code|recovery[-_ ]?code)\b/i;
const PAYMENT_RE =
  /\b(?:cc[-_ ]?(?:number|num|csc|cvv|cvc|exp|expiry|name)|credit[-_ ]?card|debit[-_ ]?card|card[-_ ]?number|cardnumber|cvv|cvc|csc|expir(?:y|ation)|iban|routing[-_ ]?number|bank[-_ ]?account|card[-_ ]?pan)\b/i;
const TOKEN_VALUE_RE =
  /^(?:Bearer\s+\S+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}|sk[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})$/i;

export function parseHttpOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function fieldDescriptorText(field: TeachFieldMeta | undefined): string {
  if (!field) return "";
  return [field.autocomplete, field.name, field.id, field.label, field.placeholder]
    .filter(Boolean)
    .join(" ");
}

/** Classifies whether a form field belongs to a password, MFA, or payment surface. */
export function classifySensitiveField(
  field: TeachFieldMeta | undefined,
): SensitivePauseReason | undefined {
  if (!field) return undefined;
  const inputType = (field.inputType ?? "").toLowerCase();
  const autocomplete = (field.autocomplete ?? "").toLowerCase();
  const text = fieldDescriptorText(field);
  if (inputType === "password" || PASSWORD_RE.test(text)) return "password";
  if (autocomplete === "one-time-code" || MFA_RE.test(text)) return "mfa";
  if (autocomplete.startsWith("cc-") || PAYMENT_RE.test(text)) return "payment";
  return undefined;
}

/** Classifies whether a URL or landmark text indicates a password, MFA, or payment step. */
export function classifySensitiveSurface(
  field: TeachFieldMeta | undefined,
  landmark: PageLandmark | undefined,
): SensitivePauseReason | undefined {
  const fromField = classifySensitiveField(field);
  if (fromField) return fromField;
  if (!landmark) return undefined;
  const text = [landmark.name, landmark.ariaLabel, landmark.testId, landmark.id, landmark.selector]
    .filter(Boolean)
    .join(" ");
  if (PASSWORD_RE.test(text)) return "password";
  if (MFA_RE.test(text)) return "mfa";
  if (PAYMENT_RE.test(text)) return "payment";
  return undefined;
}

export function isSecretHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_HEADERS.has(lower) || isSessionSecretHeader(name);
}

export function isCookieHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "cookie" || lower === "set-cookie";
}

export function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 8) return false;
  return TOKEN_VALUE_RE.test(trimmed);
}

export function isSecretParamName(name: string): boolean {
  return (
    SECRET_QUERY_PARAM.test(name) ||
    PASSWORD_RE.test(name) ||
    MFA_RE.test(name) ||
    PAYMENT_RE.test(name)
  );
}

const SECRET_PLACEHOLDER_RE = /^secret:\d+$/;

export function isSecretPlaceholder(value: string): boolean {
  return SECRET_PLACEHOLDER_RE.test(value);
}

export function formatSecretPlaceholder(index: number): string {
  return `secret:${index}`;
}

function landmarkSignature(clean: Omit<PageLandmark, "signature">): string | undefined {
  if (clean.testId) return `testid:${clean.testId}`;
  if (clean.id) return `id:${clean.id}`;
  if (clean.role && clean.name) return `role:${clean.role}[${clean.name}]`;
  if (clean.ariaLabel) return `label:${clean.ariaLabel}`;
  if (clean.selector) return `selector:${clean.selector}`;
  if (clean.role) return `role:${clean.role}`;
  return undefined;
}

function trimField(value: string | undefined, max?: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return max ? trimmed.slice(0, max) : trimmed;
}

export function buildLandmark(
  input: Partial<Omit<PageLandmark, "signature">> | undefined,
): PageLandmark | undefined {
  if (!input) return undefined;
  const testId = trimField(input.testId);
  const id = trimField(input.id);
  const role = trimField(input.role);
  const name = trimField(input.name, 120);
  const ariaLabel = trimField(input.ariaLabel, 120);
  const selector = trimField(input.selector, 240);
  const formAction = trimField(input.formAction, 240);
  const clean: Omit<PageLandmark, "signature"> = {
    ...(testId ? { testId } : {}),
    ...(id ? { id } : {}),
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(selector ? { selector } : {}),
    ...(formAction ? { formAction } : {}),
  };
  const signature = landmarkSignature(clean);
  return signature ? { ...clean, signature } : undefined;
}

/**
 * Ephemeral in-memory registry mapping raw secrets seen during one capture session to
 * `secret:<n>` placeholders. Never serialized; wiped on stop/revoke/delete/expire/forget.
 */
export class SecretPlaceholderRegistry {
  private nextIndex = 1;
  private readonly rawToPlaceholder = new Map<string, string>();
  private readonly placeholderToRaw = new Map<string, string>();

  /** Registers a raw secret value and returns its stable `secret:<n>` placeholder. */
  register(raw: string): string {
    if (isSecretPlaceholder(raw)) return raw;
    const existing = this.rawToPlaceholder.get(raw);
    if (existing) return existing;
    const placeholder = formatSecretPlaceholder(this.nextIndex++);
    this.rawToPlaceholder.set(raw, placeholder);
    this.placeholderToRaw.set(placeholder, raw);
    return placeholder;
  }

  /** Lists all assigned `secret:<n>` placeholders without exposing any raw values. */
  placeholders(): string[] {
    return [...this.placeholderToRaw.keys()];
  }

  get size(): number {
    return this.placeholderToRaw.size;
  }

  /** Forgets a single placeholder and its raw value mapping. */
  forgetPlaceholder(placeholder: string): boolean {
    const raw = this.placeholderToRaw.get(placeholder);
    if (raw === undefined) return false;
    this.placeholderToRaw.delete(placeholder);
    this.rawToPlaceholder.delete(raw);
    return true;
  }

  /** Clears all secret mappings from memory. */
  clear(): void {
    this.rawToPlaceholder.clear();
    this.placeholderToRaw.clear();
  }

  /** Replaces any registered raw secret value inside a string with its `secret:<n>` token. */
  scrubString(text: string): string {
    if (!text || this.rawToPlaceholder.size === 0) return text;
    let out = text;
    // Longest first so overlapping prefixes are masked completely.
    const entries = [...this.rawToPlaceholder.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [raw, placeholder] of entries) {
      if (raw.length > 0 && out.includes(raw)) {
        out = out.split(raw).join(placeholder);
      }
      if (raw.length > 0) {
        const encoded = encodeURIComponent(raw);
        if (encoded !== raw && out.includes(encoded)) {
          out = out.split(encoded).join(placeholder);
        }
      }
    }
    return out;
  }

  /** Checks whether a serialized string still contains any registered raw secret. */
  containsRawSecret(text: string): boolean {
    if (!text || this.rawToPlaceholder.size === 0) return false;
    for (const raw of this.rawToPlaceholder.keys()) {
      if (raw.length > 0 && text.includes(raw)) return true;
      if (raw.length > 0) {
        const encoded = encodeURIComponent(raw);
        if (encoded !== raw && text.includes(encoded)) return true;
      }
    }
    return false;
  }

  /** Scrubs headers, replacing secret/cookie values with `secret:<n>`. */
  scrubHeaders(headers: Record<string, string> | undefined): {
    headers: Record<string, string>;
    hasCookies: boolean;
    hasSecrets: boolean;
  } {
    const out: Record<string, string> = {};
    let hasCookies = false;
    let hasSecrets = false;
    if (!headers) return { headers: out, hasCookies, hasSecrets };
    for (const [key, value] of Object.entries(headers)) {
      if (value === "") {
        out[key] = value;
        continue;
      }
      if (isCookieHeaderName(key)) {
        hasCookies = true;
        hasSecrets = true;
        out[key] = this.register(value);
        continue;
      }
      if (isSecretHeaderName(key) || looksLikeSecretValue(value)) {
        hasSecrets = true;
        out[key] = this.register(value);
        continue;
      }
      out[key] = this.scrubString(value);
    }
    return { headers: out, hasCookies, hasSecrets };
  }

  /** Scrubs secret query parameters and registered raw secrets from a URL string. */
  scrubUrl(rawUrl: string): { url: string; redacted: boolean } {
    let redacted = false;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      const scrubbed = this.scrubString(rawUrl);
      return { url: scrubbed, redacted: scrubbed !== rawUrl };
    }
    for (const [key, value] of [...parsed.searchParams.entries()]) {
      if (isSecretParamName(key) || looksLikeSecretValue(value)) {
        parsed.searchParams.set(key, this.register(value));
        redacted = true;
      } else {
        const scrubbed = this.scrubString(value);
        if (scrubbed !== value) {
          parsed.searchParams.set(key, scrubbed);
          redacted = true;
        }
      }
    }
    const finalUrl = this.scrubString(parsed.toString());
    if (finalUrl !== rawUrl) redacted = true;
    return { url: finalUrl, redacted };
  }

  private scrubJsonString(value: string): { value: string; redacted: boolean } {
    if (looksLikeSecretValue(value)) {
      return { value: this.register(value), redacted: true };
    }
    const scrubbed = this.scrubString(value);
    return { value: scrubbed, redacted: scrubbed !== value };
  }

  private scrubJsonObject(
    record: Record<string, unknown>,
    depth: number,
  ): { value: Record<string, unknown>; redacted: boolean } {
    let redacted = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (isSecretParamName(key) && typeof entry === "string" && entry !== "") {
        out[key] = this.register(entry);
        redacted = true;
        continue;
      }
      const next = this.scrubJson(entry, depth + 1);
      if (next.redacted) redacted = true;
      out[key] = next.value;
    }
    return { value: out, redacted };
  }

  /** Recursively scrubs secret keys and known raw secret values from parsed JSON. */
  scrubJson(value: unknown, depth = 0): { value: unknown; redacted: boolean } {
    if (depth > 16 || value === null || value === undefined) {
      return { value, redacted: false };
    }
    if (typeof value === "string") return this.scrubJsonString(value);
    if (typeof value !== "object") return { value, redacted: false };
    if (Array.isArray(value)) {
      let redacted = false;
      const items = value.map((item) => {
        const next = this.scrubJson(item, depth + 1);
        if (next.redacted) redacted = true;
        return next.value;
      });
      return { value: items, redacted };
    }
    return this.scrubJsonObject(value as Record<string, unknown>, depth);
  }
}
