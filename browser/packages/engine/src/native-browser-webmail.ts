// Sign-in codes and verification links from the user's own webmail, read silently from the
// sessions they are already signed in to. Gmail is read from its Atom feed (one login per account
// index, no tab); Outlook and Proton are read from a tab that is already open, through the
// extension's scripting API in the background, so no window is raised and no foreground tab is
// opened. Every read is read-only and only the newest matching message for this site is used.
//
// The scanner is pure apart from the ports it is given, so its ordering, filtering and status
// rules are unit-testable without a browser. It always answers with a structured status: the
// caller says what to do on "timeout" or "no-session" instead of guessing.

export type WebmailProvider = "gmail" | "outlook" | "proton";

export const WEBMAIL_PROVIDERS: readonly WebmailProvider[] = ["gmail", "outlook", "proton"];

export interface WebmailMessage {
  text: string;
  /** When the message was sent; a preview with no date carries the scan's own clock. */
  issued: number;
}

export interface WebmailSource {
  provider: WebmailProvider;
  /** The webmail account this text came from, when the provider exposes one. */
  account?: string;
  messages: WebmailMessage[];
}

export interface WebmailFinding {
  /** The one-time code, when the message carries one. */
  code?: string;
  /** A verification link on the site's own domain, when the message carries one instead. */
  link?: string;
  provider: WebmailProvider;
  account?: string;
}

export interface WebmailSourceSummary {
  provider: WebmailProvider;
  account?: string;
  messages: number;
}

export type WebmailStatus = "found" | "timeout" | "no-session";

export interface WebmailScan {
  status: WebmailStatus;
  finding?: WebmailFinding;
  /** What was read, per provider and account: never the message text. */
  sources: WebmailSourceSummary[];
  waitedMs: number;
}

export interface WebmailTab {
  id: number;
  url: string;
}

export interface WebmailPorts {
  now?(): number;
  sleep?(ms: number): Promise<void>;
  /** True once another source has answered, so a long poll stops instead of running on. */
  stopped?(): boolean;
  /** The feed's text with the user's own cookies; undefined when it cannot be read. */
  fetchText(url: string): Promise<string | undefined>;
  /** Gmail account indexes this profile is signed in to (0 is the default account). */
  gmailAccounts?(): Promise<number[]>;
  /** The user's open tabs. Reading one never focuses it. */
  openTabs(): Promise<WebmailTab[]>;
  /** The visible message previews in an already-open webmail tab, newest first. */
  readPreviewLines(tabId: number): Promise<string[]>;
}

export interface WebmailRequest {
  site: string;
  since?: number;
  waitMs?: number;
  pollMs?: number;
  /** Previews that were already on screen when the code was requested. */
  before?: Set<string>;
}

const RECENT_MS = 5 * 60_000;
const DEFAULT_POLL_MS = 4_000;
const MAX_WAIT_MS = 300_000;

const CODE_WORDS = /\b(code|otp|passcode|one.?time|verification|verify|security|login|sign.?in)\b/i;
const MONEY_WORDS =
  /\b(payment|pay|paid|transaction|transfer|debit(ed)?|credit(ed)?|card ending|purchase|amount|upi|rs\.?|inr|usd)\b|[₹$€£]/i;

/** The site's own name ("github" for github.com), which a message about it usually mentions. */
export function brandOf(site: string): string {
  const parts = site
    .replace(/^www\./, "")
    .toLowerCase()
    .split(".");
  return (
    (parts.length > 2 && (parts.at(-2)?.length ?? 4) <= 3 ? parts.at(-3) : parts.at(-2)) ?? site
  ).toLowerCase();
}

/** The code in a message, when it reads like a sign-in code and not a payment approval. */
export function codeIn(text: string): string | undefined {
  if (!CODE_WORDS.test(text) || MONEY_WORDS.test(text)) return undefined;
  // Word-boundary only: "barcode 482913" or "decode: 482913" must never read as a code message.
  const near = text.match(
    /(?:\bcode|\botp\b|\bpasscode\b|\bpin\b)[^A-Za-z0-9]{0,30}(?:is[^A-Za-z0-9]{0,5})?([A-Z]{0,3}-?\d{4,8})\b/i,
  );
  if (near?.[1]) return near[1].replace(/^[A-Z]{1,3}-/i, "");
  const mixed = mixedCode(text);
  if (mixed) return mixed;
  const before = text.match(/\b(\d{4,8})\b[^.]{0,40}(?:is your|is the|as your)/i);
  if (before?.[1]) return before[1];
  const digits = [...text.matchAll(/(?<![#\w-])\d{4,8}\b/g)].map((match) => match[0]);
  return digits.find((value) => !/^(19|20)\d\d$/.test(value));
}

// Letters and digits mixed (Booking.com mails "3K7XQ2"): upper case only, at least one digit,
// right after a code word or alone on its line, so ordinary words are never taken for one.
const isMixed = (token: string) =>
  /^[A-Z0-9]{4,8}$/.test(token) && /\d/.test(token) && /[A-Z]/.test(token);

function mixedCode(text: string): string | undefined {
  const after =
    /(?:\bcode\b|\botp\b|\bpasscode\b|\bpin\b)[^A-Za-z0-9]{0,30}(?:is\b[^A-Za-z0-9]{0,5})?([A-Za-z0-9]{4,8})\b/gi;
  for (const match of text.matchAll(after)) if (match[1] && isMixed(match[1])) return match[1];
  return text
    .split("\n")
    .map((line) => line.trim())
    .find(isMixed);
}

/** A link on the site's own domain, from a message that reads like a verification mail. */
export function verifyLinkIn(text: string, site: string): string | undefined {
  const host = site.toLowerCase().replace(/^www\./, "");
  const links = [...text.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((match) =>
    match[0].replace(/[.,;:!?]+$/, ""),
  );
  for (const link of links) {
    try {
      const url = new URL(link);
      if (url.hostname !== host && !url.hostname.endsWith("." + host)) continue;
      const intent = `${url.pathname}${url.search}`;
      if (/\b(verify|confirm|activat\w*|magic|sign.?in|login|token|validate)\b/i.test(intent))
        return link;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The provider a tab belongs to, and the account when the URL carries it. */
export function providerOfTab(
  url: string,
): { provider: WebmailProvider; account?: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (/(^|\.)mail\.google\.com$/.test(host)) {
    const account = parsed.pathname.match(/\/mail\/u\/(\d+)/)?.[1];
    return { provider: "gmail", ...(account ? { account: `u${account}` } : {}) };
  }
  if (/(^|\.)mail\.proton\.me$/.test(host) || /(^|\.)mail\.protonmail\.com$/.test(host)) {
    return { provider: "proton" };
  }
  if (/(^|\.)outlook\.(office|office365|live)\.com$/.test(host) || /(^|\.)outlook\.com$/.test(host))
    return { provider: "outlook" };
  return undefined;
}

/** One Atom entry per message, newest first, from a Gmail feed. */
export function messagesFromFeed(feed: string, issuedAt: number): WebmailMessage[] {
  return [...feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g)]
    .map((match) => {
      const entry = match[1] ?? "";
      const field = (name: string) =>
        entry.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "";
      const issued = Date.parse(field("issued") || field("modified"));
      const text = [field("title"), field("summary"), field("name"), field("email")]
        .join(" ")
        .replace(/&amp;/g, "&")
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"');
      return { text, issued: Number.isFinite(issued) ? issued : issuedAt };
    })
    .sort((a, b) => b.issued - a.issued);
}

/** The key a preview snapshot uses, so a message already on screen is never read twice. */
export function previewKey(source: WebmailSource, line: string): string {
  return `${source.provider}|${source.account ?? ""}|${line}`;
}

/**
 * The newest code or link for this site across every source. A message that mentions the site
 * wins over one that does not; within a group the newest wins. A payment or transfer approval is
 * never a sign-in code.
 */
export function pickFinding(
  sources: readonly WebmailSource[],
  options: { site: string; since: number; before?: Set<string> },
): WebmailFinding | undefined {
  const brand = brandOf(options.site);
  const fresh = sources
    .flatMap((source) =>
      source.messages
        .filter((message) => message.issued >= options.since - 60_000)
        .filter((message) => !options.before?.has(previewKey(source, message.text)))
        .map((message) => ({ source, message })),
    )
    .sort((a, b) => b.message.issued - a.message.issued);
  const ranked = [
    ...fresh.filter((row) => row.message.text.toLowerCase().includes(brand)),
    ...fresh.filter((row) => !row.message.text.toLowerCase().includes(brand)),
  ];
  for (const { source, message } of ranked) {
    const code = codeIn(message.text);
    if (code) return { code, provider: source.provider, ...accountOf(source) };
    const link = verifyLinkIn(message.text, options.site);
    if (link) return { link, provider: source.provider, ...accountOf(source) };
  }
  return undefined;
}

function accountOf(source: WebmailSource): { account?: string } {
  return source.account ? { account: source.account } : {};
}

/** What is on screen now in every signed-in webmail tab, for `before` on the next scan. */
export async function snapshotWebmail(ports: WebmailPorts): Promise<Set<string>> {
  const seen = new Set<string>();
  for (const source of await tabSources(ports)) {
    const lines = source.messages.map((message) => message.text);
    for (const line of lines) seen.add(previewKey(source, line));
  }
  return seen;
}

function nowOf(ports: WebmailPorts): number {
  return ports.now ? ports.now() : Date.now();
}

function sleepFor(ports: WebmailPorts): (ms: number) => Promise<void> {
  return ports.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

async function gmailSources(
  ports: WebmailPorts,
  issuedAt: number,
  missing: Set<number>,
): Promise<WebmailSource[]> {
  const indexes = (await ports.gmailAccounts?.().catch(() => undefined)) ?? [0, 1, 2];
  const feeds = await Promise.all(
    [...new Set(indexes.filter((index) => Number.isInteger(index) && index >= 0 && index < 10))]
      // An index with no feed is a signed-out account slot: it is asked for once per scan, not
      // again on every poll, so probing three slots costs three requests in total.
      .filter((index) => !missing.has(index))
      .slice(0, 5)
      .map(async (index): Promise<WebmailSource | undefined> => {
        const feed = await ports
          .fetchText(`https://mail.google.com/mail/u/${index}/feed/atom`)
          .catch(() => undefined);
        // A signed-in but empty inbox is still a feed; a login page is not a feed and never will
        // be during this wait.
        if (!feed || !/<feed[\s>]/i.test(feed)) {
          missing.add(index);
          return undefined;
        }
        return {
          provider: "gmail" as const,
          account: `u${index}`,
          messages: messagesFromFeed(feed, issuedAt),
        };
      }),
  );
  return feeds.filter((source): source is WebmailSource => Boolean(source?.messages.length));
}

async function tabSources(ports: WebmailPorts): Promise<WebmailSource[]> {
  const tabs = await ports.openTabs().catch(() => [] as WebmailTab[]);
  const seen = new Set<number>();
  const sources: WebmailSource[] = [];
  for (const tab of tabs) {
    const provider = providerOfTab(tab.url);
    if (!provider || seen.has(tab.id)) continue;
    seen.add(tab.id);
    const lines = await ports.readPreviewLines(tab.id).catch(() => [] as string[]);
    const messages = lines
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text) => ({ text, issued: nowOf(ports) }));
    if (messages.length)
      sources.push({
        ...provider,
        ...(provider.account ? { account: provider.account } : {}),
        messages,
      });
  }
  return sources;
}

/**
 * Reads every signed-in webmail source and waits, polling, for a code or link for this site.
 * `since` is when the code was requested: older mail is never used. The answer is structured;
 * "timeout" means the right mailboxes were read and nothing arrived in time.
 */
export async function scanWebmail(
  ports: WebmailPorts,
  request: WebmailRequest,
): Promise<WebmailScan> {
  const started = nowOf(ports);
  const since = Math.max(request.since ?? 0, started - RECENT_MS);
  const waitMs = Math.min(Math.max(request.waitMs ?? 60_000, 0), MAX_WAIT_MS);
  const sleep = sleepFor(ports);
  // Account slots with no feed: probed once, skipped for the rest of this scan.
  const missing = new Set<number>();
  for (;;) {
    if (ports.stopped?.())
      return { status: "timeout", sources: [], waitedMs: nowOf(ports) - started };
    const sources = [
      ...(await gmailSources(ports, started, missing)),
      ...(await tabSources(ports)),
    ];
    const finding = pickFinding(sources, {
      site: request.site,
      since,
      ...(request.before ? { before: request.before } : {}),
    });
    const waitedMs = nowOf(ports) - started;
    if (finding) return { status: "found", finding, sources: summaryOf(sources), waitedMs };
    if (waitedMs >= waitMs)
      return {
        status: sources.length ? "timeout" : "no-session",
        sources: summaryOf(sources),
        waitedMs,
      };
    await sleep(Math.min(request.pollMs ?? DEFAULT_POLL_MS, waitMs - waitedMs));
  }
}

function summaryOf(sources: readonly WebmailSource[]): WebmailSourceSummary[] {
  return sources.map((source) => ({
    provider: source.provider,
    ...(source.account ? { account: source.account } : {}),
    messages: source.messages.length,
  }));
}
