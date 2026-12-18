// A site can answer a request with a page instead of the data it asked for: F5 BIG-IP ASM's
// "The requested URL was rejected" page (bobcmn/TSPD), a Cloudflare/Akamai bot wall, an image
// CAPTCHA, or a 429. The status is often 200 and the content type is text/html while the caller
// expected JSON, a PDF or bytes. Retrying such an answer in a loop is exactly what extends the
// block, so it is named once, as data, and the caller stops.
//
// detectSoftBlock is self-contained (no imports, no outer constants) because its source is also
// embedded in the browser-code sandbox for page.fetchJson and page.fetchToFile: the server-side
// and in-page checks cannot drift.

export type SoftBlockCode = "PROXY_ERROR" | "WAF_CHALLENGE" | "CAPTCHA_REQUIRED" | "RATE_LIMITED";

export interface SoftBlock {
  code: SoftBlockCode;
  /** The bot-defense vendor the page names, when it is recognisable. */
  vendor?: string;
  reason: string;
  /** Whether one more try (after the wait) could work. A CAPTCHA or WAF wall cannot be retried. */
  retryable: boolean;
  /** How long the site asked the caller to wait, when it said. */
  retryAfterMs?: number;
}

export interface SoftBlockInput {
  status?: number | undefined;
  /** The response Content-Type header, lower case or not. */
  contentType?: string | undefined;
  /** Response headers, by name (any case). */
  headers?: Record<string, string | undefined> | undefined;
  /** A bounded slice of the response body (the first few KB is enough). */
  body?: string | undefined;
  /** What the caller needed: a JSON document, a PDF, bytes or text. */
  expected?: "json" | "pdf" | "binary" | "zip" | "png" | "jpeg" | "text" | undefined;
  /** A Chrome net:: error the request failed with. */
  netError?: string | undefined;
  /** Several empty responses in a row make a silent block, not a dead network. */
  repeatedEmpty?: number | undefined;
}

/**
 * Names a soft block, a proxy failure or a rate limit, or returns null for an ordinary answer.
 * Pure and self-contained: its source is embedded in the page sandbox as well.
 */
export function detectSoftBlock(input: SoftBlockInput): SoftBlock | null {
  const header = (name: string): string | undefined => {
    const headers = input.headers;
    if (!headers) return undefined;
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) return headers[key];
    return undefined;
  };
  const afterMs = (): number | undefined => {
    const value = header("retry-after")?.trim();
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 3_600_000);
    const at = Date.parse(value);
    return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 3_600_000)) : undefined;
  };
  const net = String(input.netError ?? "");
  if (/ERR_(SOCKS|PROXY|TUNNEL)_/.test(net))
    return {
      code: "PROXY_ERROR",
      reason:
        "the proxy between this browser and the site failed (SOCKS or tunnel); check the proxy before retrying",
      retryable: true,
    };
  const empty = Number(input.repeatedEmpty ?? 0);
  if (/ERR_EMPTY_RESPONSE/.test(net) && empty >= 2)
    return {
      code: "RATE_LIMITED",
      reason:
        "the site kept closing the connection with an empty answer, which is a silent block, not a dead host",
      retryable: false,
    };
  const status = Number(input.status ?? 0);
  const retryAfter = afterMs();
  if (status === 429 || (status === 503 && retryAfter !== undefined))
    return {
      code: "RATE_LIMITED",
      reason: "the site is throttling requests (HTTP " + status + ")",
      retryable: true,
      ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
    };
  const body = String(input.body ?? "").slice(0, 200_000);
  const contentType = String(input.contentType ?? header("content-type") ?? "").toLowerCase();
  const html = contentType.includes("text/html") || /^\s*<(!doctype|html|head|body)/i.test(body);
  const text = body + "\n" + JSON.stringify(input.headers ?? {});
  const captcha =
    /(what code is in the image|g-recaptcha|h-captcha|cf-turnstile|px-captcha|arkose|funcaptcha|captcha-delivery\.com|please (verify|complete the security check)|verify you are (a )?human)/i.test(
      text,
    );
  if (captcha)
    return {
      code: "CAPTCHA_REQUIRED",
      vendor: /cf-turnstile|challenges\.cloudflare\.com/i.test(text)
        ? "cloudflare"
        : /h-captcha/i.test(text)
          ? "hcaptcha"
          : /px-captcha|perimeterx/i.test(text)
            ? "perimeterx"
            : /captcha-delivery|datadome/i.test(text)
              ? "datadome"
              : "captcha",
      reason: "the site wants a human check before it answers",
      retryable: false,
    };
  const f5 =
    /(bobcmn|\/tspd\/\?type=|tspd\/|the requested url was rejected|support id|big-?ip|web application firewall)/i.test(
      text,
    ) && html;
  if (f5)
    return {
      code: "WAF_CHALLENGE",
      vendor: "f5",
      reason: "the F5 BIG-IP web application firewall answered instead of the site",
      retryable: false,
    };
  if (
    /(just a moment|attention required|cf_chl_opt|challenge-platform|cdn-cgi\/challenge|cf-mitigated|ray id)/i.test(
      text,
    ) &&
    html
  )
    return {
      code: "WAF_CHALLENGE",
      vendor: "cloudflare",
      reason: "the Cloudflare bot check answered instead of the site",
      retryable: false,
    };
  if (/(akamai bot manager|_abck|ak_bmsc|reference #\d|akamai-reference-id)/i.test(text) && html)
    return {
      code: "WAF_CHALLENGE",
      vendor: "akamai",
      reason: "the Akamai bot defense answered instead of the site",
      retryable: false,
    };
  if (
    /(request blocked|access denied|web application firewall|incident id|request unsuccessful)/i.test(
      text,
    ) &&
    html
  )
    return {
      code: "WAF_CHALLENGE",
      reason: "a web application firewall answered instead of the site",
      retryable: false,
    };
  const expected = input.expected;
  if (expected && expected !== "text" && html && (status === 0 || (status >= 200 && status < 300)))
    return {
      code: "WAF_CHALLENGE",
      reason:
        "the site answered an HTML page while " +
        (expected === "json" ? "JSON" : expected === "pdf" ? "a PDF" : "bytes") +
        " was expected, which is a soft block",
      retryable: false,
    };
  return null;
}

/** "CODE: reason" for an exception, with the vendor and the wait when there is one. */
export function softBlockMessage(block: SoftBlock): string {
  const vendor = block.vendor ? ` (${block.vendor})` : "";
  const wait =
    block.retryAfterMs !== undefined
      ? `; the site asked for ${Math.ceil(block.retryAfterMs / 1000)}s`
      : "";
  return `${block.code}: ${block.reason}${vendor}${wait}`;
}

/** The hand-off call that clears a check, or the wait a rate limit needs. */
export function portalHandoffHint(block: SoftBlock): string {
  if (block.code === "CAPTCHA_REQUIRED")
    return "await bu.handoff('Please finish the human check', {wait: true})";
  if (block.code === "WAF_CHALLENGE")
    return "await bu.handoff('Please finish the check on this site', {wait: true})";
  if (block.code === "RATE_LIMITED")
    return `wait ${Math.max(30, Math.ceil((block.retryAfterMs ?? 60_000) / 1000))}s before one retry, with fewer requests in parallel`;
  return "check the proxy, then retry once";
}

/** A thrown soft block keeps its typed data for the caller that records the cooldown. */
export class PortalBlockError extends Error {
  readonly block: SoftBlock;
  readonly status?: number;
  constructor(block: SoftBlock, status?: number) {
    super(`${softBlockMessage(block)}; Next: ${portalHandoffHint(block)}`);
    this.name = "PortalBlockError";
    this.block = block;
    if (status !== undefined) this.status = status;
  }
}

/** The source of detectSoftBlock, evaluated into the browser-code sandbox. */
export const SOFT_BLOCK_SOURCE = `var __detectSoftBlock = ${detectSoftBlock.toString()};`;
