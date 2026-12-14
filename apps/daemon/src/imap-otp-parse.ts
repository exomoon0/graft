// Pure parsing half of the read-only IMAP OTP fetcher: headers, MIME bodies, code extraction,
// candidate windowing. No sockets here; the client in imap-otp.ts uses only BODY.PEEK reads.

export interface OtpMessageInput {
  subject: string;
  from: string;
  bodyText: string;
}

export interface OtpExtractOptions {
  /** Allow a bare standalone code without keyword proximity. */
  allowBare?: boolean;
}

export interface MailCandidate {
  seq: number;
  uid: number | null;
  date: Date | null;
  internalDate: Date | null;
  from: string;
  subject: string;
}

export interface CandidateFilter {
  windowSeconds: number;
  now: number;
  from?: string;
  subject?: string;
}

const FUTURE_SKEW_MS = 60_000;
const BODY_TEXT_CAP = 256_000;

/* ------------------------------------------------------------------ */
/* MIME helpers (headers, encoded-words, transfer decoding, bodies)    */
/* ------------------------------------------------------------------ */

function decodeBytes(bytes: Buffer, charset?: string): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Unknown charset label: fall through to UTF-8.
    }
  }
  return bytes.toString("utf8");
}

/** Decode RFC 2047 encoded-words (`=?utf-8?B?...?=` / `?Q?...?=`). */
export function decodeEncodedWords(value: string): string {
  return value.replace(
    /=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_whole, charset: string, encoding: string, text: string) => {
      try {
        if (encoding.toUpperCase() === "B") {
          return decodeBytes(Buffer.from(text, "base64"), charset);
        }
        const spaced = text.replace(/_/g, " ");
        const bytes: number[] = [];
        for (let i = 0; i < spaced.length; i += 1) {
          if (spaced[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(spaced.slice(i + 1, i + 3))) {
            bytes.push(parseInt(spaced.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            bytes.push(spaced.charCodeAt(i) & 0xff);
          }
        }
        return decodeBytes(Buffer.from(bytes), charset);
      } catch {
        return text;
      }
    },
  );
}

interface HeaderField {
  name: string;
  value: string;
}

function parseHeaderFields(block: string): HeaderField[] {
  const fields: HeaderField[] = [];
  for (const rawLine of block.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(rawLine) && fields.length > 0) {
      const lastField = fields[fields.length - 1];
      if (lastField) lastField.value += ` ${rawLine.trim()}`;
      continue;
    }
    const colon = rawLine.indexOf(":");
    if (colon <= 0) continue;
    fields.push({
      name: rawLine.slice(0, colon).trim().toLowerCase(),
      value: rawLine.slice(colon + 1).trim(),
    });
  }
  return fields;
}

function headerValue(fields: HeaderField[], name: string): string {
  return fields.find((field) => field.name === name)?.value ?? "";
}

export interface ParsedMailHeaders {
  date: string;
  from: string;
  subject: string;
}

export function parseMailHeaders(block: string): ParsedMailHeaders {
  const fields = parseHeaderFields(block);
  return {
    date: headerValue(fields, "date"),
    from: decodeEncodedWords(headerValue(fields, "from")),
    subject: decodeEncodedWords(headerValue(fields, "subject")),
  };
}

const IMAP_MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/** Parse an IMAP `INTERNALDATE` (`12-Dec-2026 10:15:00 +0530`) or RFC 2822 date. */
export function parseMailDate(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const internal =
    /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})$/.exec(
      trimmed,
    );
  if (internal) {
    const monthName = internal[2];
    const month = monthName === undefined ? undefined : IMAP_MONTHS[monthName.toLowerCase()];
    if (month === undefined) return null;
    const [, day, , year, hh, mm, ss, sign, offH, offM] = internal;
    const offsetMs = (Number(offH) * 60 + Number(offM)) * 60_000 * (sign === "-" ? -1 : 1);
    const utc = Date.UTC(Number(year), month, Number(day), Number(hh), Number(mm), Number(ss));
    return new Date(utc - offsetMs);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

function decodeQuotedPrintable(body: string): string {
  const joined = body.replace(/=\r\n|=\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i += 1) {
    if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return decodeBytes(Buffer.from(bytes));
}

function decodeTransfer(body: string, encoding: string): string {
  const kind = encoding.trim().toLowerCase();
  if (kind === "base64") {
    return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (kind === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_whole, code: string) => String.fromCodePoint(Number(code)));
}

function contentTypeParams(value: string): { type: string; boundary: string | null } {
  const semi = value.indexOf(";");
  const type = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase() || "text/plain";
  const match = /(?:^|;)\s*boundary="?([^";]+)"?/i.exec(value);
  return { type, boundary: match?.[1] ?? null };
}

function multipartTexts(body: string, boundary: string, depth: number): string[] {
  const plain: string[] = [];
  const html: string[] = [];
  for (const part of body.split(`--${boundary}`).slice(1)) {
    const trimmed = part.replace(/^\r\n|--\r\n$|--$/, "");
    if (!trimmed.trim() || trimmed.startsWith("--")) continue;
    const partHead = trimmed.slice(0, Math.max(0, trimmed.search(/\r\n\r\n|\n\n/)));
    const partType = contentTypeParams(
      headerValue(parseHeaderFields(partHead), "content-type"),
    ).type;
    const texts = extractBodyTextPart(trimmed.replace(/--\s*$/, ""), depth + 1);
    if (partType === "text/html") html.push(...texts);
    else plain.push(...texts);
  }
  return plain.length > 0 ? plain : html;
}

function extractBodyTextPart(raw: string, depth: number): string[] {
  const splitAt = raw.search(/\r\n\r\n|\n\n/);
  const head = splitAt === -1 ? raw : raw.slice(0, splitAt);
  const body = splitAt === -1 ? "" : raw.slice(splitAt + (raw.startsWith("\r\n", splitAt) ? 4 : 2));
  const fields = parseHeaderFields(head);
  const { type, boundary } = contentTypeParams(headerValue(fields, "content-type"));
  const encoding = headerValue(fields, "content-transfer-encoding");

  if (type.startsWith("multipart/") && boundary && depth < 4) {
    return multipartTexts(body, boundary, depth);
  }
  if (type === "text/html") return [stripHtml(decodeTransfer(body, encoding))];
  if (type.startsWith("text/") || type === "") return [decodeTransfer(body, encoding)];
  // Non-text leaf parts (attachments etc.) are deliberately not decoded.
  return [];
}

/**
 * Best-effort plain-text view of a message for OTP extraction only. The
 * result is used internally and is never part of the public fetch result.
 */
export function extractBodyText(rawMessage: string): string {
  const capped = rawMessage.slice(0, BODY_TEXT_CAP);
  return extractBodyTextPart(capped, 0).join("\n").slice(0, BODY_TEXT_CAP);
}

/* ------------------------------------------------------------------ */
/* OTP extraction                                                      */
/* ------------------------------------------------------------------ */

const OTP_KEYWORDS =
  "(?:otp|one[-\\s]?time(?:\\s+(?:password|passcode|code))?|verification|verify|security\\s+code|authentication|authenticator|confirmation|confirm|passcode|login\\s+code|sign[-\\s]?in\\s+code|pin|code)";
const CODE_ALTERNATIVES =
  "(\\d(?:[ -]\\d){3,7}|\\d{4,8}|\\d{2,4}(?:[ -]\\d{2,4})+|[A-Za-z0-9]{4,8})";
const KEYWORD_FILLER = "(?:[\\s:=\\-\\u2013\\u2014]+|is|your|the|to|verify|valid|for|a|an)*";

function normalizeCandidate(raw: string): string | null {
  const compact = raw.replace(/[ -]/g, "");
  if (/^\d+$/.test(compact)) {
    return compact.length >= 4 && compact.length <= 8 ? compact : null;
  }
  if (!/^[A-Za-z0-9]{4,8}$/.test(compact)) return null;
  // Alphanumeric codes must mix letters and digits; words alone never match.
  return /[A-Za-z]/.test(compact) && /\d/.test(compact) ? compact : null;
}

function isDateLike(raw: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(raw) ||
    /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(raw) ||
    /^\d{1,2}[- ][A-Za-z]{3,}[- ]\d{4}$/.test(raw)
  );
}

function hasContextGuard(text: string, index: number, length: number): boolean {
  const before = text.slice(Math.max(0, index - 14), index);
  const after = text.slice(index + length, index + length + 14);
  // Part of a longer number/code, a date, an amount, or a decimal.
  if (/[\dA-Za-z]$/.test(before)) return false;
  if (/^[\dA-Za-z]/.test(after)) return false;
  if (/[/]$/.test(before) || /^[/]/.test(after)) return false;
  if (/[₹$€£]\s*$/.test(before)) return false;
  if (/,\d$/.test(before) || /^,\d/.test(after)) return false;
  if (/^\.\d/.test(after)) return false;
  if (before.includes("://")) return false;
  return true;
}

interface CodeCandidate {
  code: string;
  index: number;
  rank: number;
}

function collectCandidates(
  text: string,
  pattern: RegExp,
  rank: number,
  out: CodeCandidate[],
): void {
  // Manual scan: an invalid hit (for example the word "code" itself matched
  // as an alphanumeric candidate after "verification") must not consume the
  // text, because the real code usually starts right after it. On rejection
  // the scan resumes one character past the match start.
  let match: RegExpExecArray | null;
  let guard = 0;
  while ((match = pattern.exec(text)) !== null && guard < 10_000) {
    guard += 1;
    const raw = match[1];
    if (raw === undefined) break;
    const code = normalizeCandidate(raw);
    const at = match.index + match[0].indexOf(raw);
    if (!code || isDateLike(raw) || !hasContextGuard(text, at, raw.length)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    out.push({ code, index: at, rank });
    if (pattern.lastIndex <= match.index) pattern.lastIndex = match.index + 1;
  }
}

/**
 * Extract an OTP from message text.
 *
 * Priority order (first tier with a hit wins, earliest hit inside a tier):
 * 1. code after an OTP keyword (`verification code: 123456`,
 *    `your OTP is AB12CD`, `code to verify: 123 456`);
 * 2. code before a keyword (`123456 is your verification code`);
 * 3. bare standalone code — only when `allowBare` is set (a sender/subject
 *    filter was supplied by the caller, or the subject itself mentions an
 *    OTP keyword).
 *
 * Guards reject date fragments, amounts (`1,499.00`, `$5000`), decimals,
 * parts of longer digit/alphanumeric runs, URL fragments, and bare
 * year-like 4-digit values (1900-2099) in the keyword-free tier.
 */
export function extractOtpFromText(text: string, options: OtpExtractOptions = {}): string | null {
  const candidates: CodeCandidate[] = [];

  collectCandidates(
    text,
    new RegExp(`\\b${OTP_KEYWORDS}\\b${KEYWORD_FILLER}?${CODE_ALTERNATIVES}`, "gi"),
    0,
    candidates,
  );
  collectCandidates(
    text,
    new RegExp(`${CODE_ALTERNATIVES}\\s+(?:is\\s+)?(?:your\\s+)?${OTP_KEYWORDS}\\b`, "gi"),
    1,
    candidates,
  );

  if (candidates.length === 0 && options.allowBare) {
    const bare: CodeCandidate[] = [];
    collectCandidates(text, new RegExp(`${CODE_ALTERNATIVES}`, "g"), 2, bare);
    // Drop bare year-like hits, then prefer 6-digit codes, earliest first.
    const usable = bare.filter(
      (candidate) =>
        !(
          /^\d{4}$/.test(candidate.code) &&
          Number(candidate.code) >= 1900 &&
          Number(candidate.code) <= 2099
        ),
    );
    usable.sort((a, b) => {
      const rankOf = (code: string) => (code.length === 6 ? 0 : code.length === 5 ? 1 : 2);
      return rankOf(a.code) - rankOf(b.code) || a.index - b.index;
    });
    candidates.push(...usable);
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const firstCandidate = candidates[0];
  return firstCandidate === undefined ? null : firstCandidate.code;
}

/** Extract an OTP from a message, searching subject first, then body text. */
export function extractOtpFromMessage(
  message: OtpMessageInput,
  filters: { from?: string; subject?: string } = {},
): string | null {
  const subjectHasKeyword = new RegExp(`\\b${OTP_KEYWORDS}\\b`, "i").test(message.subject);
  const allowBare = Boolean(filters.from || filters.subject) || subjectHasKeyword;
  return extractOtpFromText(`${message.subject}\n${message.bodyText}`, { allowBare });
}

/* ------------------------------------------------------------------ */
/* Candidate window/filter selection                                   */
/* ------------------------------------------------------------------ */

export function effectiveCandidateDate(candidate: MailCandidate): Date | null {
  return candidate.date ?? candidate.internalDate;
}

/**
 * Keep candidates whose effective timestamp lies in the trailing window
 * (messages up to 60s in the future are tolerated for clock skew), apply the
 * optional sender/subject substring filters, and sort newest first.
 */
export function selectCandidates(
  candidates: MailCandidate[],
  filter: CandidateFilter,
): MailCandidate[] {
  const start = filter.now - filter.windowSeconds * 1000;
  return candidates
    .filter((candidate) => {
      const when = effectiveCandidateDate(candidate);
      if (!when) return false;
      const time = when.getTime();
      if (time < start || time > filter.now + FUTURE_SKEW_MS) return false;
      if (filter.from && !candidate.from.toLowerCase().includes(filter.from.toLowerCase()))
        return false;
      if (filter.subject && !candidate.subject.toLowerCase().includes(filter.subject.toLowerCase()))
        return false;
      return true;
    })
    .sort((a, b) => {
      const byDate =
        (effectiveCandidateDate(b)?.getTime() ?? 0) - (effectiveCandidateDate(a)?.getTime() ?? 0);
      return byDate !== 0 ? byDate : b.seq - a.seq;
    });
}
