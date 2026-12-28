// Per-process CSPRNG-nonce content boundary markers and honest output-size capping for
// untrusted page-sourced text, errors, and dialog strings across CLI and MCP surfaces.

export const DEFAULT_MAX_OUTPUT_CHARS = 60_000;

export interface BoundaryMeta {
  nonce: string;
  origin?: string;
}

export interface BoundaryOptions {
  nonce?: string;
  origin?: string;
  label?: string;
}

export interface TruncationResult {
  text: string;
  truncated: boolean;
  originalLength: number;
  maxChars?: number;
}

let cachedProcessNonce: string | undefined;

/** Generate a fresh 128-bit CSPRNG hex nonce. */
export function newBoundaryNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Stable CSPRNG nonce shared across untrusted boundary wrappers in the current process. */
export function processBoundaryNonce(): string {
  cachedProcessNonce ??= newBoundaryNonce();
  return cachedProcessNonce;
}

function sanitizeHeaderValue(value: string, maxLen = 200): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) out += " ";
    else out += ch;
  }
  return out.replace(/--+/g, "-").trim().slice(0, maxLen);
}

/** Normalize an origin string (or URL) so page-controlled characters cannot break marker lines. */
export function sanitizeBoundaryOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const trimmed = origin.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const safe = sanitizeHeaderValue(parsed.origin === "null" ? parsed.href : parsed.origin);
    return safe || undefined;
  } catch {
    const safe = sanitizeHeaderValue(trimmed);
    return safe || undefined;
  }
}

function sanitizeLabel(label: string | undefined, fallback: string): string {
  const raw = sanitizeHeaderValue(label ?? fallback, 64);
  return raw.replace(/[^a-zA-Z0-9._-]/g, "-") || fallback;
}

/** Wrap untrusted page-sourced text in per-process CSPRNG-nonce boundary markers. */
export function wrapContentBoundary(text: string, options: BoundaryOptions = {}): string {
  const nonce = options.nonce ?? processBoundaryNonce();
  const label = sanitizeLabel(options.label, "untrusted-page-content");
  const origin = sanitizeBoundaryOrigin(options.origin);
  const meta = origin ? ` nonce=${nonce} origin=${origin}` : ` nonce=${nonce}`;
  return `--- begin ${label}${meta} ---\n${text}\n--- end ${label} nonce=${nonce} ---`;
}

/** Wrap an untrusted page-sourced error string in nonce boundary markers. */
export function wrapErrorBoundary(error: string, options: BoundaryOptions = {}): string {
  return wrapContentBoundary(error, {
    ...options,
    label: options.label ?? "untrusted-page-error",
  });
}

/** Wrap an untrusted page-sourced dialog string in nonce boundary markers. */
export function wrapDialogBoundary(message: string, options: BoundaryOptions = {}): string {
  return wrapContentBoundary(message, {
    ...options,
    label: options.label ?? "untrusted-page-dialog",
  });
}

/** Attach `_boundary: { nonce, origin? }` metadata to a JSON payload. */
export function withBoundaryJson<T>(
  value: T,
  options: BoundaryOptions = {},
): Record<string, unknown> & { _boundary: BoundaryMeta } {
  const nonce = options.nonce ?? processBoundaryNonce();
  const origin = sanitizeBoundaryOrigin(options.origin);
  const _boundary: BoundaryMeta = origin ? { nonce, origin } : { nonce };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), _boundary };
  }
  return { value, _boundary };
}

/** Parse a `--max-output` character cap (positive safe integer). */
export function parseMaxOutput(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("--max-output requires a positive integer character count");
  if (!/^\d+$/.test(trimmed))
    throw new Error(
      `Invalid --max-output value ${JSON.stringify(raw)}; expected a positive integer`,
    );
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(
      `Invalid --max-output value ${JSON.stringify(raw)}; expected a positive integer`,
    );
  return value;
}

/** Cap text to `maxChars` characters with an honest truncation marker when clipped. */
export function truncateOutput(text: string, maxChars?: number): TruncationResult {
  const originalLength = text.length;
  if (maxChars === undefined || maxChars <= 0 || originalLength <= maxChars) {
    return {
      text,
      truncated: false,
      originalLength,
      ...(maxChars !== undefined && maxChars > 0 ? { maxChars } : {}),
    };
  }
  const omitted = originalLength - maxChars;
  const marker = `\n[... truncated: ${omitted} of ${originalLength} characters omitted (max-output=${maxChars})]`;
  return {
    text: text.slice(0, maxChars) + marker,
    truncated: true,
    originalLength,
    maxChars,
  };
}

/**
 * Strip a single matching boundary envelope produced by `wrapContentBoundary`, returning the
 * inner text and metadata when valid, or undefined when the input is not wrapped.
 */
export function unwrapContentBoundary(
  wrapped: string,
): { text: string; label: string; nonce: string; origin?: string } | undefined {
  const firstNl = wrapped.indexOf("\n");
  const lastNl = wrapped.lastIndexOf("\n");
  if (firstNl < 0 || lastNl <= firstNl) return undefined;
  const header = wrapped.slice(0, firstNl);
  const footer = wrapped.slice(lastNl + 1);
  const hMatch = /^--- begin ([a-zA-Z0-9._-]+) nonce=([a-f0-9]+)(?: origin=(.+))? ---$/.exec(
    header,
  );
  if (!hMatch) return undefined;
  const [, label, nonce, origin] = hMatch;
  const expectedFooter = `--- end ${label} nonce=${nonce} ---`;
  if (footer !== expectedFooter) return undefined;
  return {
    text: wrapped.slice(firstNl + 1, lastNl),
    label: label as string,
    nonce: nonce as string,
    ...(origin ? { origin } : {}),
  };
}
