// Bounded, cancellable OTP polling over any injected mailbox source (a catch-all IMAP inbox, a
// plus-address alias inbox, or a test inbox). The daemon's IMAP fetcher (apps/daemon
// imap-otp.ts) is one such source; this helper only polls, filters by sender / recipient /
// pattern, and extracts the code. Mailbox credentials never enter this module: the source owns
// connecting, and the result carries the code only. Missing is a clean handoff signal
// (OTP_NOT_FOUND), never a thrown transport error.

export interface OtpMailMessage {
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  /** Epoch milliseconds, when the source knows it. Fresher messages are preferred. */
  dateMs?: number;
}

/** One mailbox read. Implementations must stay read-only. */
export type OtpMailSource = () => Promise<readonly OtpMailMessage[]>;

export interface PollForOtpOptions {
  source: OtpMailSource;
  /** Case-insensitive substring filter on From. */
  sender?: string;
  /** Case-insensitive exact-or-alias filter on the recipient headers. */
  recipient?: string;
  /** A plus-address alias (user+tag@host) or a bare alias tag to match against the recipient. */
  alias?: string;
  /** Custom code pattern; a capturing group 1 (or the whole match) is the code. */
  pattern?: RegExp;
  /** Only codes from messages at or after this epoch-ms instant count as fresh. */
  sinceMs?: number;
  /** Total polling budget. Default 90s, clamped to [0, 300s]. */
  timeoutMs?: number;
  /** Delay between polls. Default 2s. */
  intervalMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type PollForOtpResult =
  | { found: true; code: string; from: string | null }
  | { found: false; code: null; reason: "OTP_NOT_FOUND" | "CANCELLED"; handoff: string };

export const OTP_HANDOFF =
  "no fresh code arrived in the mailbox: hand off to the user (bu.handoff) instead of polling again";

const CODE_CONTEXT = /(otp|one[- ]time|verification|verify|code|pin|token)/i;

function recipientText(message: OtpMailMessage): string {
  return [message.to ?? ""].join(" ").toLowerCase();
}

function aliasMatches(message: OtpMailMessage, wanted: string): boolean {
  const text = recipientText(message);
  if (!text) return false;
  const lowered = wanted.toLowerCase();
  if (text.includes(lowered)) return true;
  // A bare tag matches the plus-address form user+tag@host.
  return text.includes(`+${lowered}@`) || text.includes(`+${lowered}.`);
}

function matchesFilters(message: OtpMailMessage, options: PollForOtpOptions): boolean {
  if (options.sender && !(message.from ?? "").toLowerCase().includes(options.sender.toLowerCase()))
    return false;
  if (options.recipient && !aliasMatches(message, options.recipient)) {
    // An exact recipient that is a full address also matches the bare text.
    if (!recipientText(message).includes(options.recipient.toLowerCase())) return false;
  }
  if (options.alias && !aliasMatches(message, options.alias)) return false;
  if (
    options.sinceMs !== undefined &&
    message.dateMs !== undefined &&
    message.dateMs < options.sinceMs
  )
    return false;
  return true;
}

/** Extracts a code from free text: the custom pattern when given, else a digit code near a code word. */
export function extractOtpCode(text: string, pattern?: RegExp): string | undefined {
  if (pattern) {
    const match = pattern.exec(text);
    return match ? (match[1] ?? match[0]) : undefined;
  }
  let fallback: string | undefined;
  for (const match of text.matchAll(/\b\d{4,8}\b/g)) {
    const start = match.index ?? 0;
    const window = text.slice(Math.max(0, start - 48), start + match[0].length + 16);
    if (CODE_CONTEXT.test(window)) return match[0];
    fallback ??= match[0];
  }
  return fallback;
}

function codeFrom(message: OtpMailMessage, options: PollForOtpOptions): string | undefined {
  return (
    extractOtpCode(message.body ?? "", options.pattern) ??
    extractOtpCode(message.subject ?? "", options.pattern)
  );
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Polls a mailbox source until a fresh code matching the filters appears, the budget runs out,
 * or the signal aborts. A source that throws counts as an empty poll (transient), never as the
 * answer. Bounded by timeoutMs and cancellable at every wait.
 */
export async function pollForOtp(options: PollForOtpOptions): Promise<PollForOtpResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + Math.min(Math.max(options.timeoutMs ?? 90_000, 0), 300_000);
  const interval = Math.max(0, options.intervalMs ?? 2_000);
  for (;;) {
    if (options.signal?.aborted)
      return { found: false, code: null, reason: "CANCELLED", handoff: OTP_HANDOFF };
    let messages: readonly OtpMailMessage[] = [];
    try {
      messages = await options.source();
    } catch {
      messages = [];
    }
    if (options.signal?.aborted)
      return { found: false, code: null, reason: "CANCELLED", handoff: OTP_HANDOFF };
    const fresh = [...messages]
      .filter((message) => matchesFilters(message, options))
      .sort((left, right) => (right.dateMs ?? 0) - (left.dateMs ?? 0));
    for (const message of fresh) {
      const code = codeFrom(message, options);
      if (code) return { found: true, code, from: message.from ?? null };
    }
    const remaining = deadline - now();
    if (remaining <= 0 || interval <= 0)
      return { found: false, code: null, reason: "OTP_NOT_FOUND", handoff: OTP_HANDOFF };
    await sleep(Math.min(interval, remaining));
    // Loop again: the read at the top counts a code landing exactly on the deadline.
  }
}
