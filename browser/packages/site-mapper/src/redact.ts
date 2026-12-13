import { TEXT_CAP, truncationNote } from "./sync-text.js";
import { boundedReplace } from "./bounded-regex.js";
import type { Overrides } from "./types.js";

// Redaction for everything that leaves the machine or goes into a shareable file: reports,
// exported specs, samples and curl examples. The local site model keeps real values so calls work.

export const SECRET_HEADERS =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|csrf-token|x-amz-security-token)$|token|secret|session|password|signature|x-.*-key$/i;
export const SECRET_KEYS =
  /^(password|passwd|pwd|pass|secret|client_secret|token|access_?token|refresh_?token|id_?token|api_?key|apikey|authorization|auth|session(_?id)?|sid|ssn|card_?number|cc_?number|cvv|cvc|otp|pin|private_?key|csrf(_?token)?|xsrf(_?token)?|authenticity_token)$/i;
/**
 * The PII mask set for stored abilities and logs: full-key matches for personal data a saved
 * example or a log line must never keep. Deliberately narrower than "any contact field": a
 * person's name or company is often the ability's own working data, while these values
 * identify or reach the person (or their money) on their own.
 */
export const PII_KEYS =
  /^(e-?mail(_?address)?|phone(_?number)?|mobile(_?number)?|telephone|tel_?number|dob|date_?of_?birth|birth_?date|passport(_?number)?|aadhaar(_?number)?|aadhar(_?number)?|pan(_?number|_?card)?|tax_?id|ssn|social_?security(_?number)?|iban|bank_?account(_?number)?|account_?number|routing_?number|card_?holder(_?name)?|cardholder_?name|cc_?exp(?:iry)?|card_?expir\w*|expiry|exp_?date|expiration_?date|address_?(line)?[12]|street_?address|postal_?code|zip_?code)$/i;

/** A key whose value is a secret or PII: masked in redacted output, examples and logs. */
export function isSensitiveKey(key: string): boolean {
  return SECRET_KEYS.test(key) || PII_KEYS.test(key);
}
// Every repeat is bounded and every match starts only where the last run of its characters
// begins, so redaction is linear in the input. The old unbounded email pattern was quadratic: a
// few hundred KB of request body (analytics payloads) held Graft's daemon for 35 s, and its
// supervisor killed it with every running chat.
const JWT = /\beyJ[\w-]{6,4096}\.[\w-]{6,8192}\.[\w-]{6,4096}\b/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g;
const PHONE = /(?<![\w/.-])\+?\d[\d\s().-]{8,18}\d(?![\w/.-])/g;
const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

export interface Redactor {
  header(name: string, value: string): string;
  text(value: string): string;
  json<T>(value: T): T;
  headers(headers: Record<string, string>): Record<string, string>;
  body(body: string | undefined): string | undefined;
}

/**
 * A redaction rule too slow for one value hides the whole value: never leaks it, never aborts
 * the export. A pattern that is invalid or over-long still says so.
 */
function redactWith(pattern: string, value: string): string {
  try {
    return boundedReplace(pattern, value, "<redacted>", {
      flags: "g",
      inputLimit: TEXT_CAP,
      label: "redact pattern",
    });
  } catch (error) {
    if (/took too long|regex budget/.test(String(error))) return "<redacted>";
    throw error;
  }
}

export function createRedactor(rules: Overrides["redact"] = {}): Redactor {
  const extraHeaders = (rules.headers ?? []).map((h) => h.toLowerCase());
  const extraKeys = new Set((rules.keys ?? []).map((k) => k.toLowerCase()));
  const patterns = rules.patterns ?? [];
  const text = (value: string): string => {
    if (value.length > TEXT_CAP) return truncationNote("redact.text", value.length);
    let out = value.replace(JWT, "<jwt>").replace(EMAIL, "<email>");
    out = out.replace(CARD, (match) => (luhn(match.replace(/\D/g, "")) ? "<card>" : match));
    out = out.replace(PHONE, (match) =>
      match.replace(/\D/g, "").length >= 10 && !/^\d{13}$/.test(match) && !/^\d{10}$/.test(match)
        ? "<phone>"
        : match,
    );
    for (const pattern of patterns) out = redactWith(pattern, out);
    return out;
  };
  const json = <T>(value: T): T =>
    redactJson(
      value,
      text,
      (key) => isSensitiveKey(key) || extraKeys.has(key.toLowerCase()),
    ) as T;
  const header = (name: string, value: string) =>
    SECRET_HEADERS.test(name) || extraHeaders.includes(name.toLowerCase())
      ? "<redacted>"
      : text(value);
  return {
    header,
    text,
    json,
    headers: (headers) =>
      Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, header(name, value)]),
      ),
    body: (body) => {
      if (body === undefined) return undefined;
      try {
        return JSON.stringify(json(JSON.parse(body)));
      } catch {
        if (/^[\w%.~+-]+=[^&]*(&[\w%.~+-]+=[^&]*)*$/.test(body)) {
          const params = new URLSearchParams(body);
          for (const key of [...params.keys()])
            if (isSensitiveKey(key) || extraKeys.has(key.toLowerCase()))
              params.set(key, "<redacted>");
          return text(params.toString());
        }
        return text(body);
      }
    },
  };
}

function redactJson(
  value: unknown,
  text: (value: string) => string,
  secret: (key: string) => boolean,
): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJson(item, text, secret));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        secret(key) && item !== null && typeof item !== "object"
          ? "<redacted>"
          : redactJson(item, text, secret),
      ]),
    );
  return typeof value === "string" ? text(value) : value;
}

function luhn(digits: string): boolean {
  if (digits.length < 13) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

export function redactUrl(url: string, redactor: Redactor): string {
  try {
    const parsed = new URL(url);
    for (const [key, value] of [...parsed.searchParams])
      parsed.searchParams.set(
        key,
        isSensitiveKey(key) || /key|token|sig/i.test(key) ? "<redacted>" : redactor.text(value),
      );
    return redactor.text(parsed.pathname) === parsed.pathname
      ? parsed.href.replace(/%3Credacted%3E/g, "<redacted>")
      : parsed.origin + redactor.text(parsed.pathname) + parsed.search;
  } catch {
    return redactor.text(url);
  }
}
