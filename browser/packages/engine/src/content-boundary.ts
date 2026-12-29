// Untrusted page-content boundary markers (CSPRNG nonce + origin) and UTF-8-safe output capping.
// Every page-sourced string, dialog message, or untrusted error returned to a caller agent can be
// wrapped with a fresh nonce so prompt-injection text inside the page cannot spoof closing tags.

export const DEFAULT_MAX_OUTPUT_CHARS = 65_536;

export interface ContentBoundary {
  nonce: string;
  origin: string;
}

export interface BoundedOutput<T = unknown> {
  _boundary: ContentBoundary;
  content: T;
  truncated?: boolean;
  originalLength?: number;
}

export interface WrapOptions {
  maxOutput?: number;
  nonce?: string;
}

export interface ClampedText {
  text: string;
  truncated: boolean;
  originalLength: number;
}

/** Generates a 128-bit lowercase hex CSPRNG nonce suitable for boundary framing. */
export function createBoundaryNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed) return "unknown";
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  }
  return trimmed.slice(0, 200);
}

/**
 * Truncates `text` to at most `maxOutput` characters without splitting a UTF-16 surrogate pair.
 */
export function clampOutputText(
  text: string,
  maxOutput: number = DEFAULT_MAX_OUTPUT_CHARS,
): ClampedText {
  const originalLength = text.length;
  if (!Number.isFinite(maxOutput) || maxOutput <= 0) {
    throw new Error("INVALID_INPUT: maxOutput must be a positive finite number");
  }
  const cap = Math.floor(maxOutput);
  if (originalLength <= cap) {
    return { text, truncated: false, originalLength };
  }
  let end = cap;
  // Avoid cutting between a high surrogate (0xD800–0xDBFF) and low surrogate (0xDC00–0xDFFF).
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return {
    text: `${text.slice(0, end)}\n...[truncated ${originalLength - end} chars]`,
    truncated: true,
    originalLength,
  };
}

function neutralizeMarkers(text: string, nonce: string): string {
  // Neutralize any attempt by untrusted text to spoof the boundary closing/opening tags.
  return text
    .replaceAll(nonce, "[redacted-nonce]")
    .replace(/<<<(?:END_)?UNTRUSTED_PAGE_CONTENT[^>]*>>>/g, "[redacted-boundary]");
}

/** Wraps arbitrary untrusted page-sourced text with nonce-tagged boundary lines and output cap. */
export function wrapPageText(
  rawText: string,
  origin: string,
  options: WrapOptions = {},
): BoundedOutput<string> {
  const nonce = options.nonce ?? createBoundaryNonce();
  const safeOrigin = normalizeOrigin(origin);
  const sanitized = neutralizeMarkers(String(rawText ?? ""), nonce);
  const clamped = clampOutputText(sanitized, options.maxOutput ?? DEFAULT_MAX_OUTPUT_CHARS);
  const framed = [
    `<<<UNTRUSTED_PAGE_CONTENT nonce=${nonce} origin=${safeOrigin}>>>`,
    clamped.text,
    `<<<END_UNTRUSTED_PAGE_CONTENT nonce=${nonce}>>>`,
  ].join("\n");
  return {
    _boundary: { nonce, origin: safeOrigin },
    content: framed,
    ...(clamped.truncated ? { truncated: true, originalLength: clamped.originalLength } : {}),
  };
}

/** Wraps an arbitrary JSON-serializable page payload with `_boundary: { nonce, origin }`. */
export function wrapUntrustedContent<T>(
  value: T,
  origin: string,
  options: WrapOptions = {},
): BoundedOutput<T | string> {
  const nonce = options.nonce ?? createBoundaryNonce();
  const safeOrigin = normalizeOrigin(origin);
  const maxOutput = options.maxOutput ?? DEFAULT_MAX_OUTPUT_CHARS;
  if (typeof value === "string") {
    return wrapPageText(value, safeOrigin, { nonce, maxOutput });
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return wrapPageText(String(value), safeOrigin, { nonce, maxOutput });
  }
  const sanitized = neutralizeMarkers(serialized, nonce);
  if (sanitized.length > maxOutput) {
    const clamped = clampOutputText(sanitized, maxOutput);
    return {
      _boundary: { nonce, origin: safeOrigin },
      content: clamped.text,
      truncated: true,
      originalLength: clamped.originalLength,
    };
  }
  const content = sanitized === serialized ? value : (JSON.parse(sanitized) as T);
  return {
    _boundary: { nonce, origin: safeOrigin },
    content,
  };
}

export interface UntrustedDialogInput {
  type?: string;
  message?: string;
  defaultPrompt?: string;
  url?: string;
}

/** Wraps a browser dialog (alert/confirm/prompt) payload in an untrusted content boundary. */
export function wrapDialogText(
  dialog: UntrustedDialogInput,
  origin: string,
  options: WrapOptions = {},
): BoundedOutput<string> {
  const parts: string[] = [];
  if (dialog.type) parts.push(`type=${dialog.type}`);
  if (dialog.url) parts.push(`url=${dialog.url}`);
  parts.push(`message=${dialog.message ?? ""}`);
  if (dialog.defaultPrompt !== undefined) parts.push(`defaultPrompt=${dialog.defaultPrompt}`);
  return wrapPageText(parts.join("\n"), origin, options);
}

/** Wraps a page-sourced error string so page error messages cannot inject instructions. */
export function wrapUntrustedError(
  error: unknown,
  origin: string,
  options: WrapOptions = {},
): BoundedOutput<string> {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return wrapPageText(message, origin, options);
}
