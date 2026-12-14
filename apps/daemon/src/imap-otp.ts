// Read-only IMAP OTP fetcher over TLS: a tiny IMAP4rev1 subset (LOGIN, EXAMINE, SEARCH,
// FETCH BODY.PEEK, LOGOUT). It never issues STORE, COPY, MOVE, EXPUNGE, DELETE or CHECK, and
// every FETCH uses BODY.PEEK, so mail is never marked seen or mutated. The result holds only
// the extracted code plus sender and timestamp. Credentials stay in memory: never logged,
// persisted, or echoed into errors (server/socket text is scrubbed for the password first).
// TLS is the default (port 993); `secure: false` exists only so loopback tests can use a fake
// plaintext server. One mailbox per call (default INBOX), opened read-only with EXAMINE;
// callers narrow further with the from/subject filters. Transient connection/timeout failures
// retry a bounded number of times; auth and protocol failures never retry.

import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import {
  effectiveCandidateDate,
  extractBodyText,
  extractOtpFromMessage,
  parseMailDate,
  parseMailHeaders,
  selectCandidates,
  type CandidateFilter,
  type MailCandidate,
} from "./imap-otp-parse.js";

export {
  decodeEncodedWords,
  effectiveCandidateDate,
  extractBodyText,
  extractOtpFromMessage,
  extractOtpFromText,
  parseMailDate,
  parseMailHeaders,
  selectCandidates,
  stripHtml,
  type CandidateFilter,
  type MailCandidate,
  type OtpExtractOptions,
  type OtpMessageInput,
  type ParsedMailHeaders,
} from "./imap-otp-parse.js";

export interface OtpFetchResult {
  found: boolean;
  code: string | null;
  from: string | null;
  timestamp: string | null;
}

export interface ImapOtpOptions {
  host: string;
  port?: number;
  user: string;
  password: string;
  /** Only messages inside this trailing window are considered. Default 120s. */
  windowSeconds?: number;
  /** Case-insensitive substring filter on the decoded `From` header. */
  from?: string;
  /** Case-insensitive substring filter on the decoded `Subject` header. */
  subject?: string;
  mailbox?: string;
  timeoutMs?: number;
  /** Clock override for deterministic tests. Returns epoch milliseconds. */
  now?: () => number;
  /**
   * Plaintext socket instead of TLS. Test-only escape hatch for a loopback
   * fake server; production callers should leave the default (`993` + TLS).
   */
  secure?: boolean;
  maxCandidates?: number;
  maxBodyFetches?: number;
  /** Bounded retries for transient connection/timeout failures. Default 2, max 3. */
  retries?: number;
}

export type ImapOtpErrorCode =
  "MISSING_CREDENTIALS" | "AUTH_FAILED" | "TIMEOUT" | "CONNECTION" | "PROTOCOL";

export class ImapOtpError extends Error {
  override readonly name = "ImapOtpError";
  readonly code: ImapOtpErrorCode;

  constructor(code: ImapOtpErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const DEFAULT_OTP_WINDOW_SECONDS = 120;
export const DEFAULT_IMAP_TIMEOUT_MS = 15_000;
const NOT_FOUND: OtpFetchResult = {
  found: false,
  code: null,
  from: null,
  timestamp: null,
};

/** Replace every occurrence of a secret (raw or IMAP-quoted form) in text. */
export function scrubImapSecret(text: string, secret: string): string {
  if (!secret) return text;
  const quoted = secret.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  let out = text.split(secret).join("[redacted]");
  if (quoted !== secret) out = out.split(quoted).join("[redacted]");
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ */
/* Minimal IMAP4rev1 client (LOGIN/EXAMINE/SEARCH/FETCH PEEK/LOGOUT)   */
/* ------------------------------------------------------------------ */

interface ResponseUnit {
  text: string;
  literals: string[];
}

class StreamReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: { resolve: () => void; reject: (error: Error) => void } | null = null;

  constructor(
    stream: Socket,
    private readonly deadline: number,
    private readonly secret: string,
  ) {
    stream.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    });
    stream.on("end", () => {
      this.ended = true;
      this.pump();
    });
    stream.on("error", (error: Error) => {
      this.failure = new ImapOtpError(
        "CONNECTION",
        scrubImapSecret(`IMAP connection failed: ${errorMessage(error)}`, secret),
      );
      this.pump();
    });
  }

  private pump(): void {
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    if (this.failure) waiter.reject(this.failure);
    else waiter.resolve();
  }

  private waitForData(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.buffer.length > 0 || this.ended) return Promise.resolve();
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(
        new ImapOtpError("TIMEOUT", scrubImapSecret("IMAP OTP fetch timed out", this.secret)),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(
          new ImapOtpError("TIMEOUT", scrubImapSecret("IMAP OTP fetch timed out", this.secret)),
        );
      }, remaining);
      this.waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }

  async readLine(): Promise<string> {
    for (;;) {
      const at = this.buffer.indexOf(0x0a);
      if (at !== -1) {
        const line = this.buffer.subarray(0, at).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(at + 1);
        return line;
      }
      if (this.failure) throw this.failure;
      if (this.ended) {
        const rest = this.buffer.toString("utf8").replace(/\r$/, "");
        this.buffer = Buffer.alloc(0);
        if (rest === "") {
          throw new ImapOtpError(
            "CONNECTION",
            scrubImapSecret("IMAP connection closed unexpectedly", this.secret),
          );
        }
        return rest;
      }
      await this.waitForData();
    }
  }

  async readExact(count: number): Promise<string> {
    for (;;) {
      if (this.buffer.length >= count) {
        const bytes = this.buffer.subarray(0, count).toString("utf8");
        this.buffer = this.buffer.subarray(count);
        return bytes;
      }
      if (this.failure) throw this.failure;
      if (this.ended) {
        throw new ImapOtpError(
          "PROTOCOL",
          scrubImapSecret("IMAP stream ended inside a FETCH literal", this.secret),
        );
      }
      await this.waitForData();
    }
  }

  /** One logical response line, folding a trailing `{n}` literal inline. */
  async readUnit(): Promise<ResponseUnit> {
    const first = await this.readLine();
    const literal = /\{(\d+)\}$/.exec(first);
    if (!literal) return { text: first, literals: [] };
    const body = await this.readExact(Number(literal[1]));
    const rest = await this.readLine();
    return { text: `${first}${body}${rest}`, literals: [body] };
  }
}

function quoteImap(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function assertNoCrLf(value: string, field: string): void {
  if (/[\r\n]/.test(value))
    throw new ImapOtpError("PROTOCOL", `${field} must not contain CR or LF`);
}

const IMAP_MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatImapDate(date: Date): string {
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${day}-${IMAP_MONTH_NAMES[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

function parseFetchCandidate(seq: number, unit: ResponseUnit): MailCandidate {
  const uidMatch = /\bUID (\d+)/.exec(unit.text);
  const internalMatch = /INTERNALDATE "([^"]+)"/.exec(unit.text);
  const headers = parseMailHeaders(unit.literals[0] ?? "");
  return {
    seq,
    uid: uidMatch ? Number(uidMatch[1]) : null,
    date: parseMailDate(headers.date),
    internalDate: internalMatch?.[1] ? parseMailDate(internalMatch[1]) : null,
    from: headers.from,
    subject: headers.subject,
  };
}

interface ResolvedImapConfig {
  host: string;
  user: string;
  password: string;
  port: number;
  windowSeconds: number;
  timeoutMs: number;
  maxCandidates: number;
  maxBodyFetches: number;
  mailbox: string;
  nowMs: number;
  deadline: number;
  secure: boolean;
}

function imapCredentials(options: ImapOtpOptions): {
  host: string;
  user: string;
  password: string;
} {
  const host = options.host?.trim() ?? "";
  const user = options.user?.trim() ?? "";
  const password = options.password ?? "";
  const missing: string[] = [];
  if (!host) missing.push("host (--host or GRAFT_IMAP_HOST)");
  if (!user) missing.push("user (--user or GRAFT_IMAP_USER)");
  if (!password) missing.push("password (--env GRAFT_IMAP_PASSWORD or --stdin)");
  if (missing.length > 0) {
    // Field names only: no values are echoed, and no connection is attempted.
    throw new ImapOtpError(
      "MISSING_CREDENTIALS",
      `otp-fetch is missing ${missing.join(", ")}; refusing to connect without credentials`,
    );
  }
  assertNoCrLf(host, "host");
  assertNoCrLf(user, "user");
  assertNoCrLf(password, "password");
  return { host, user, password };
}

function imapTimeoutMs(options: ImapOtpOptions): number {
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAP_TIMEOUT_MS;
  assertPositive(timeoutMs, "timeout must be a positive number of milliseconds");
  return timeoutMs;
}

function resolveImapConfig(options: ImapOtpOptions): ResolvedImapConfig {
  const { host, user, password } = imapCredentials(options);
  const port = options.port ?? 993;
  assertImapPort(port);
  const windowSeconds = options.windowSeconds ?? DEFAULT_OTP_WINDOW_SECONDS;
  assertPositive(windowSeconds, "window seconds must be a positive number");
  const timeoutMs = imapTimeoutMs(options);
  const mailbox = options.mailbox?.trim() || "INBOX";
  assertNoCrLf(mailbox, "mailbox");
  return {
    host,
    user,
    password,
    port,
    windowSeconds,
    timeoutMs,
    maxCandidates: Math.max(1, Math.floor(options.maxCandidates ?? 50)),
    maxBodyFetches: Math.max(0, Math.floor(options.maxBodyFetches ?? 10)),
    mailbox,
    nowMs: options.now ? options.now() : Date.now(),
    deadline: Date.now() + timeoutMs,
    secure: options.secure ?? true,
  };
}

function assertImapPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ImapOtpError("PROTOCOL", "IMAP port must be an integer between 1 and 65535");
  }
}

function assertPositive(value: number, message: string): void {
  if (!Number.isFinite(value) || value <= 0) throw new ImapOtpError("PROTOCOL", message);
}

function taggedStatusOf(units: ResponseUnit[]): string {
  const last = units[units.length - 1];
  return last ? (last.text.split(/\s+/)[1] ?? "").toUpperCase() : "";
}

function searchSeqsOf(units: ResponseUnit[]): number[] {
  const seqs: number[] = [];
  for (const unit of units) {
    const match = /^\* SEARCH(?:\s+(\d+))*\s*$/.exec(unit.text.trim());
    if (!match) continue;
    for (const part of unit.text.trim().split(/\s+/).slice(2)) seqs.push(Number(part));
  }
  return seqs;
}

class ImapSession {
  private readonly socket: Socket;
  private readonly reader: StreamReader;
  private tagCounter = 0;
  private loggedIn = false;

  constructor(
    private readonly config: ResolvedImapConfig,
    private readonly options: ImapOtpOptions,
  ) {
    this.socket = config.secure
      ? tlsConnect({ host: config.host, port: config.port, servername: config.host })
      : netConnect({ host: config.host, port: config.port });
    this.reader = new StreamReader(this.socket, config.deadline, config.password);
  }

  async run(): Promise<OtpFetchResult> {
    try {
      await this.awaitConnect();
      this.assertGreeting(await this.reader.readUnit());
      await this.login();
      await this.examine();
      const seqs = await this.search();
      if (seqs.length === 0) return { ...NOT_FOUND };
      const candidates = await this.fetchHeaders(seqs);
      return await this.probeBodies(candidates);
    } catch (error) {
      if (error instanceof ImapOtpError) throw error;
      throw new ImapOtpError(
        "CONNECTION",
        scrubImapSecret(`IMAP OTP fetch failed: ${errorMessage(error)}`, this.config.password),
      );
    } finally {
      await this.logoutBestEffort();
      this.socket.destroy();
    }
  }

  private async logoutBestEffort(): Promise<void> {
    if (!this.loggedIn) return;
    try {
      const tag = this.nextTag();
      this.send(`${tag} LOGOUT`);
      await this.readUntilTagged(tag);
    } catch {
      // Logout is best-effort; the socket is destroyed by the caller either way.
    }
  }

  private async awaitConnect(): Promise<void> {
    if (!this.socket.connecting) return;
    const password = this.config.password;
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const remaining = Math.max(1, this.config.deadline - Date.now());
      const timer = setTimeout(() => {
        rejectConnect(new ImapOtpError("TIMEOUT", "IMAP OTP fetch timed out"));
      }, remaining);
      const done = (error?: Error): void => {
        clearTimeout(timer);
        if (error) {
          rejectConnect(
            new ImapOtpError(
              "CONNECTION",
              scrubImapSecret(`IMAP connection failed: ${errorMessage(error)}`, password),
            ),
          );
        } else {
          resolveConnect();
        }
      };
      this.socket.once("secureConnect", () => done());
      this.socket.once("connect", () => done());
      this.socket.once("error", done);
    }).catch((error: unknown) => {
      if (error instanceof ImapOtpError) throw error;
      throw new ImapOtpError(
        "CONNECTION",
        scrubImapSecret(`IMAP connection failed: ${errorMessage(error)}`, password),
      );
    });
  }

  private assertGreeting(greeting: ResponseUnit): void {
    if (greeting.text.startsWith("* OK") || greeting.text.startsWith("* PREAUTH")) return;
    throw new ImapOtpError(
      "PROTOCOL",
      scrubImapSecret(`Unexpected IMAP greeting: ${greeting.text}`, this.config.password),
    );
  }

  private async login(): Promise<void> {
    const tag = this.nextTag();
    const { user, password, host } = this.config;
    this.send(`${tag} LOGIN ${quoteImap(user)} ${quoteImap(password)}`);
    const units = await this.readUntilTagged(tag);
    if (taggedStatusOf(units) === "OK") {
      this.loggedIn = true;
      return;
    }
    const detail = units[units.length - 1]?.text ?? "LOGIN rejected";
    throw new ImapOtpError(
      "AUTH_FAILED",
      scrubImapSecret(`IMAP authentication failed for host ${host}: ${detail}`, password),
    );
  }

  private async examine(): Promise<void> {
    const tag = this.nextTag();
    this.send(`${tag} EXAMINE ${quoteImap(this.config.mailbox)}`);
    const units = await this.readUntilTagged(tag);
    if (taggedStatusOf(units) === "OK") return;
    const detail = units[units.length - 1]?.text ?? "";
    throw new ImapOtpError(
      "PROTOCOL",
      scrubImapSecret(
        `IMAP EXAMINE ${this.config.mailbox} failed: ${detail}`,
        this.config.password,
      ),
    );
  }

  private async search(): Promise<number[]> {
    const { nowMs, windowSeconds } = this.config;
    const searchSince = new Date(nowMs - windowSeconds * 1000 - 2 * 24 * 60 * 60 * 1000);
    const tag = this.nextTag();
    this.send(`${tag} SEARCH SINCE ${formatImapDate(searchSince)}`);
    const units = await this.readUntilTagged(tag);
    if (taggedStatusOf(units) !== "OK") throw new ImapOtpError("PROTOCOL", "IMAP SEARCH failed");
    return searchSeqsOf(units).slice(-this.config.maxCandidates);
  }

  private async fetchHeaders(candidateSeqs: number[]): Promise<MailCandidate[]> {
    const tag = this.nextTag();
    this.send(
      `${tag} FETCH ${candidateSeqs.join(",")} (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])`,
    );
    const units = await this.readUntilTagged(tag);
    if (taggedStatusOf(units) !== "OK")
      throw new ImapOtpError("PROTOCOL", "IMAP header FETCH failed");
    const candidates: MailCandidate[] = [];
    for (const unit of units) {
      const seqMatch = /^\* (\d+) FETCH\b/.exec(unit.text);
      const seqText = seqMatch?.[1];
      if (seqText !== undefined) candidates.push(parseFetchCandidate(Number(seqText), unit));
    }
    return selectCandidates(candidates, this.candidateFilter());
  }

  private candidateFilter(): CandidateFilter {
    return {
      windowSeconds: this.config.windowSeconds,
      now: this.config.nowMs,
      ...(this.options.from ? { from: this.options.from } : {}),
      ...(this.options.subject ? { subject: this.options.subject } : {}),
    };
  }

  private async probeBodies(selected: MailCandidate[]): Promise<OtpFetchResult> {
    let bodyFetches = 0;
    for (const candidate of selected) {
      if (bodyFetches >= this.config.maxBodyFetches) break;
      bodyFetches += 1;
      const found = await this.probeOne(candidate);
      if (found) return found;
    }
    return { ...NOT_FOUND };
  }

  private async probeOne(candidate: MailCandidate): Promise<OtpFetchResult | null> {
    const tag = this.nextTag();
    this.send(`${tag} FETCH ${candidate.seq} (BODY.PEEK[])`);
    const units = await this.readUntilTagged(tag);
    if (taggedStatusOf(units) !== "OK") return null;
    const raw = units
      .map((unit) => unit.literals[0])
      .find((literal): literal is string => typeof literal === "string");
    if (!raw) return null;
    const code = extractOtpFromMessage(
      {
        subject: candidate.subject,
        from: candidate.from,
        bodyText: extractBodyText(raw),
      },
      {
        ...(this.options.from ? { from: this.options.from } : {}),
        ...(this.options.subject ? { subject: this.options.subject } : {}),
      },
    );
    if (!code) return null;
    const when = effectiveCandidateDate(candidate);
    return {
      found: true,
      code,
      from: candidate.from || null,
      timestamp: when ? when.toISOString() : null,
    };
  }

  private send(line: string): void {
    this.socket.write(`${line}\r\n`);
  }

  private nextTag(): string {
    this.tagCounter += 1;
    return `a${String(this.tagCounter).padStart(3, "0")}`;
  }

  private async readUntilTagged(tag: string): Promise<ResponseUnit[]> {
    const units: ResponseUnit[] = [];
    for (;;) {
      const unit = await this.reader.readUnit();
      if (unit.text.startsWith("* BYE")) {
        throw new ImapOtpError(
          "PROTOCOL",
          scrubImapSecret(`IMAP server closed the connection: ${unit.text}`, this.config.password),
        );
      }
      units.push(unit);
      if (unit.text.startsWith(`${tag} `)) return units;
    }
  }
}

/**
 * Fetch the newest OTP inside the bounded window from a personal mailbox.
 *
 * Issues exactly: `LOGIN`, `EXAMINE`, `SEARCH SINCE <date>` (over-inclusive
 * by two days; the exact trailing-window check happens client-side),
 * `FETCH ... (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])`
 * for candidates, `FETCH <seq> (BODY.PEEK[])` per body probe (newest first,
 * bounded), and `LOGOUT`. No other commands are ever sent.
 */
async function fetchOtpViaImapOnce(options: ImapOtpOptions): Promise<OtpFetchResult> {
  const config = resolveImapConfig(options);
  const session = new ImapSession(config, options);
  return session.run();
}

/** Fetch with bounded retry: only CONNECTION/TIMEOUT failures retry, auth/protocol never do. */
export async function fetchOtpViaImap(options: ImapOtpOptions): Promise<OtpFetchResult> {
  const retries = Math.min(3, Math.max(0, Math.floor(options.retries ?? 2)));
  let attempt = 0;
  for (;;) {
    try {
      return await fetchOtpViaImapOnce(options);
    } catch (error) {
      if (
        !(error instanceof ImapOtpError) ||
        (error.code !== "CONNECTION" && error.code !== "TIMEOUT")
      )
        throw error;
      if (attempt >= retries) throw error;
      attempt += 1;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250 * 2 ** (attempt - 1)));
    }
  }
}
