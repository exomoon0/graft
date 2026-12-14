// Host-binding and redaction helpers for host-bound secret fetch: exact/suffix/subdomain
// bindings with optional ports, HTTPS scheme checks, and scrubbing of raw, URL-encoded,
// form-encoded, base64 and hex forms of a secret from any text.

export interface HostBinding {
  pattern: string;
  kind: "exact" | "suffix" | "subdomain";
  value: string;
  /** Explicit port, or null for the scheme default. */
  port: number | null;
}

export type SecretSlot =
  | { kind: "header"; name: string; template: string }
  | { kind: "query"; name: string }
  | { kind: "bearer"; name?: string }
  | { kind: "basic"; username: string };

function splitBindingPort(pattern: string, raw: string): { host: string; port: number | null } {
  const portMatch = /^([^:]+):(\d{1,5})$/.exec(raw);
  if (!portMatch) return { host: raw, port: null };
  const port = Number(portMatch[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid secret host binding "${pattern}"`);
  }
  return { host: portMatch[1] ?? raw, port };
}

function bindingKindOf(
  host: string,
  pattern: string,
): { kind: HostBinding["kind"]; value: string } {
  if (host.startsWith("*.")) return { kind: "subdomain", value: host.slice(2) };
  if (host.startsWith(".")) return { kind: "suffix", value: host.slice(1) };
  void pattern;
  return { kind: "exact", value: host };
}

function assertBindingChars(host: string, pattern: string): void {
  if (host.includes("://") || host.includes("/") || host.includes(":") || host.includes("@")) {
    throw new Error(`Invalid secret host binding "${pattern}"`);
  }
}

/** Parse one registered host pattern. A bare `*` is rejected on purpose. */
export function parseHostBinding(pattern: string): HostBinding {
  const trimmed = pattern.trim().toLowerCase().replace(/\.$/, "");
  const { host: rawHost, port } = splitBindingPort(pattern, trimmed);
  const raw = rawHost.replace(/\.$/, "");
  if (raw === "" || raw === "*") {
    throw new Error("Secret host binding must be an exact host or an explicit suffix");
  }
  assertBindingChars(raw, pattern);
  const { kind, value } = bindingKindOf(raw, pattern);
  if (value === "" || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value)) {
    throw new Error(`Invalid secret host binding "${pattern}"`);
  }
  return { pattern: port === null ? raw : `${raw}:${port}`, kind, value, port };
}

/** The effective TCP port of a URL. */
export function effectivePort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "http:" ? 80 : 443;
}

/**
 * True when a URL satisfies a binding on hostname and port. A binding with no
 * port accepts only the scheme default port, except on loopback HTTP.
 */
export function urlMatchesBinding(url: URL, binding: HostBinding): boolean {
  if (!hostMatchesBinding(url.hostname, binding)) return false;
  const port = effectivePort(url);
  if (binding.port !== null) return port === binding.port;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return true;
  return port === (url.protocol === "http:" ? 80 : 443);
}

/** True when a hostname satisfies one parsed binding. */
export function hostMatchesBinding(hostname: string, binding: HostBinding): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || host.startsWith("[")) {
    return binding.kind === "exact" && host === binding.value;
  }
  switch (binding.kind) {
    case "exact":
      return host === binding.value;
    case "suffix":
      return host === binding.value || host.endsWith(`.${binding.value}`);
    case "subdomain":
      return host.endsWith(`.${binding.value}`);
  }
}

/** True when a hostname matches any registered host pattern. */
export function hostMatchesAnyBinding(hostname: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => hostMatchesBinding(hostname, parseHostBinding(pattern)));
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/** Raw, URL-encoded, form-encoded, base64, and base64url forms of a secret. */
export function secretEncodings(value: string): string[] {
  const forms = new Set<string>([value]);
  const encoded = encodeURIComponent(value);
  forms.add(encoded);
  forms.add(encoded.replace(/%20/g, "+"));
  const base64 = Buffer.from(value, "utf8").toString("base64");
  forms.add(base64);
  forms.add(base64.replace(/=+$/, ""));
  forms.add(Buffer.from(value, "utf8").toString("base64url"));
  forms.add(encodeURIComponent(base64));
  const hex = Buffer.from(value, "utf8").toString("hex");
  forms.add(hex);
  forms.add(hex.toUpperCase());
  return [...forms]
    .filter((form) => form.length > 0)
    .sort((left, right) => right.length - left.length);
}

/** Secrets shorter than this are only redacted as standalone tokens. */
export const MIN_SUBSTRING_REDACT_LENGTH = 6;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactForm(text: string, form: string): string {
  if (form === "") return text;
  if (form.length >= MIN_SUBSTRING_REDACT_LENGTH) return text.split(form).join("[redacted]");
  // A short form would mangle unrelated text; only scrub it as a whole token.
  const pattern = new RegExp(`(?<![A-Za-z0-9_+/%-])${escapeRegExp(form)}(?![A-Za-z0-9_+/%-])`, "g");
  return text.replace(pattern, "[redacted]");
}

export function redactForms(text: string, forms: readonly string[]): string {
  let output = text;
  for (const form of forms) output = redactForm(output, form);
  return output;
}

/** Replace every encoded form of one or more secret values in a string. */
export function redactSecret(text: string, secrets: string | readonly string[]): string {
  const values = typeof secrets === "string" ? [secrets] : secrets;
  let output = text;
  for (const value of values) output = redactForms(output, secretEncodings(value));
  return output;
}

export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function buildSlotHeaders(slot: SecretSlot, value: string, headers: Headers): void {
  switch (slot.kind) {
    case "header": {
      headers.set(slot.name, slot.template.split("{{secret}}").join(value));
      return;
    }
    case "bearer": {
      headers.set(slot.name ?? "authorization", `Bearer ${value}`);
      return;
    }
    case "basic": {
      const encoded = Buffer.from(`${slot.username}:${value}`, "utf8").toString("base64");
      headers.set("authorization", `Basic ${encoded}`);
      return;
    }
    case "query":
      return;
  }
}

export function applyQuerySlot(url: URL, slot: SecretSlot, value: string): URL {
  if (slot.kind !== "query") return url;
  const next = new URL(url.href);
  next.searchParams.set(slot.name, value);
  return next;
}

export function validateSlot(slot: SecretSlot): void {
  switch (slot.kind) {
    case "header":
      if (!HEADER_NAME.test(slot.name)) throw new Error(`Invalid header name "${slot.name}"`);
      if (!slot.template.includes("{{secret}}")) {
        throw new Error('Header template must include the "{{secret}}" placeholder');
      }
      return;
    case "query":
      if (!slot.name.trim()) throw new Error("Query slot name must not be empty");
      return;
    case "bearer":
      if (slot.name !== undefined && !HEADER_NAME.test(slot.name)) {
        throw new Error(`Invalid header name "${slot.name}"`);
      }
      return;
    case "basic":
      if (!slot.username || slot.username.includes(":")) {
        throw new Error("Basic username must be non-empty and must not contain a colon");
      }
      return;
  }
}

export function validateHttpUrl(url: URL, allowLocalhostHttp: boolean): string | null {
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") {
    if (allowLocalhostHttp && isLoopbackHostname(url.hostname)) return null;
    return "Plain HTTP is refused because the lease is HTTPS-only";
  }
  return `Unsupported URL scheme "${url.protocol}"`;
}
