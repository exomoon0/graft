// Three-way bot-challenge classification, probed in an isolated world: `non-interactive`
// checks (Cloudflare "Just a moment...", Akamai/AWS WAF/DataDome silent checks) clear by
// themselves, so they are waited out (bounded, 15 s) and never clicked; `interactive`
// checks (Turnstile/reCAPTCHA/hCaptcha/PerimeterX press-and-hold) need the person, so they
// are never touched and hand off at once; `block` is a hard refusal, so retrying stops
// immediately instead of burning reputation. Generic wording ("access denied", a vendor
// name in article text) only counts on a short page, so normal articles that merely mention
// a challenge do not false-positive. The readiness gate in readiness.ts keeps its own
// contract; this classifier is the additive three-way view executors report alongside it.
import { evalIsolated } from "./cdp/isolated-world.js";
import { detectVendors, type BotVendor } from "./antibot-vendors.js";
import { noteChallengeSeen } from "./native-browser-human-input.js";

export type BotChallengeKind = "none" | "non-interactive" | "interactive" | "block";

export interface BotChallengeSnapshot {
  title?: string;
  heading?: string;
  url?: string;
  httpStatus?: number | null;
  textLength?: number;
  textSample?: string;
  /** A visible captcha widget frame or response field (Turnstile, reCAPTCHA, hCaptcha, ...). */
  captchaWidget?: boolean;
  /** The vendor challenge form/mount is present (#challenge-form and kin). */
  challengeForm?: boolean;
  /** A meta refresh tag, the classic passive redirect gate. */
  metaRefresh?: boolean;
  cookies?: string;
  scripts?: string[];
}

export interface BotChallenge {
  kind: BotChallengeKind;
  signals: string[];
  vendors: BotVendor[];
}

const SHORT_PAGE_CHARS = 2500;

const PASSIVE = [
  "just a moment",
  "checking your browser",
  "checking if the site connection is secure",
  "verifying your browser",
  "please wait while we verify",
  "please wait while we check",
  "one moment, please",
  "attention required",
  "ddos protection by",
];

const INTERACTIVE_PHRASES = [
  "verify you are human",
  "are you a robot",
  "i'm not a robot",
  "i am not a robot",
  "press and hold",
  "press & hold",
  "complete the security check",
  "select all images",
  "solve this puzzle",
];

const BLOCKED = [
  "access denied",
  "you have been blocked",
  "you've been blocked",
  "request blocked",
  "this website has been blocked",
  "403 forbidden",
  "error 403",
];

const includesAny = (haystack: string, needles: string[]): string[] =>
  needles.filter((needle) => haystack.includes(needle));

/**
 * Classifies one snapshot into the three challenge kinds. Order: a visible interactive
 * widget or phrase wins first (never touch, hand off), then a hard block on a short page,
 * then a passive silent check. Title/heading wording counts at any length; body wording
 * that is generic counts only on a short page.
 */
export function classifyBotChallenge(snapshot: BotChallengeSnapshot): BotChallenge {
  const title = (snapshot.title ?? "").trim().toLowerCase();
  const heading = (snapshot.heading ?? "").trim().toLowerCase();
  const sample = (snapshot.textSample ?? "").toLowerCase();
  const text = `${title}\n${heading}\n${sample}`;
  const head = `${title}\n${heading}`;
  const textLength = snapshot.textLength ?? (snapshot.textSample ?? "").length;
  const short = textLength < SHORT_PAGE_CHARS;
  const vendors = detectVendors({ cookies: snapshot.cookies, scripts: snapshot.scripts });
  const none: BotChallenge = { kind: "none", signals: [], vendors };

  // Interactive: a widget a person can see, or wording that asks a person to act.
  const headPhrases = includesAny(head, INTERACTIVE_PHRASES);
  const bodyPhrases = short ? includesAny(sample, INTERACTIVE_PHRASES) : [];
  if (snapshot.captchaWidget === true || headPhrases.length || bodyPhrases.length) {
    const signals: string[] = [];
    if (snapshot.captchaWidget === true) signals.push("visible captcha widget");
    if (headPhrases.length) signals.push(`interactive wording: ${headPhrases[0]}`);
    else if (bodyPhrases.length) signals.push(`interactive wording: ${bodyPhrases[0]}`);
    return { kind: "interactive", signals, vendors };
  }

  // Block: a hard refusal. Generic refusal wording counts only on a short page, and an
  // HTTP 403 on a short page is its own signal.
  if (short) {
    const blocked = includesAny(text, BLOCKED);
    if (blocked.length)
      return { kind: "block", signals: [`blocked wording: ${blocked[0]}`], vendors };
    if (snapshot.httpStatus === 403)
      return { kind: "block", signals: ["HTTP 403 on a short page"], vendors };
  }

  // Non-interactive: a silent check that clears by itself. The title says so at any length;
  // body wording, a meta refresh, a challenge form or a lone vendor on a short page count
  // only while the page is still short enough to be the check itself.
  const passiveTitle = includesAny(title, PASSIVE);
  if (passiveTitle.length)
    return { kind: "non-interactive", signals: [`passive title: ${passiveTitle[0]}`], vendors };
  if (short) {
    const passive = includesAny(text, PASSIVE);
    if (passive.length)
      return { kind: "non-interactive", signals: [`passive wording: ${passive[0]}`], vendors };
    if (snapshot.challengeForm === true)
      return { kind: "non-interactive", signals: ["challenge form present"], vendors };
    if (snapshot.metaRefresh === true)
      return { kind: "non-interactive", signals: ["meta refresh redirect"], vendors };
    if (vendors.length)
      return {
        kind: "non-interactive",
        signals: [`silent vendor check: ${vendors.join(", ")}`],
        vendors,
      };
  }
  return none;
}

export interface BotChallengeHandoff {
  reason: "captcha" | "verification";
  guidance: string;
  resume: "when-cleared";
  url?: string;
}

export interface WaitOutBotChallengeResult {
  outcome: "cleared" | "interactive" | "blocked" | "timeout";
  challenge: BotChallenge;
  polls: number;
  waitedMs: number;
  /** For `interactive` only: hand this to the user via the existing handoff surface. */
  handoff?: BotChallengeHandoff;
}

export interface WaitOutBotChallengeOptions {
  timeoutMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Waits out a non-interactive check by polling (bounded, default 15 s), never clicking or
 * reloading. Stops at once as `interactive` (with a handoff for the existing ask surface)
 * when the page asks a person to act, and as `blocked` on a hard refusal so the caller
 * stops retrying there.
 */
export async function waitOutBotChallenge(
  probe: () => Promise<BotChallengeSnapshot>,
  options: WaitOutBotChallengeOptions = {},
): Promise<WaitOutBotChallengeResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 0), 60_000);
  const intervalMs = Math.max(options.intervalMs ?? 750, 100);
  const started = now();
  let polls = 0;
  for (;;) {
    const snapshot = await probe();
    const challenge = classifyBotChallenge(snapshot);
    polls += 1;
    const waitedMs = now() - started;
    if (challenge.kind === "interactive") {
      const captcha = snapshot.captchaWidget === true;
      return {
        outcome: "interactive",
        challenge,
        polls,
        waitedMs,
        handoff: {
          reason: captcha ? "captcha" : "verification",
          guidance: captcha
            ? "A check for people: ask the user to pass it in the tab, then continue."
            : "The site wants a person to verify: ask the user to finish it in the tab.",
          resume: "when-cleared",
          ...(snapshot.url ? { url: snapshot.url } : {}),
        },
      };
    }
    if (challenge.kind === "block")
      return { outcome: "blocked", challenge, polls, waitedMs };
    if (challenge.kind === "none") return { outcome: "cleared", challenge, polls, waitedMs };
    if (waitedMs >= timeoutMs) return { outcome: "timeout", challenge, polls, waitedMs };
    await sleep(Math.min(intervalMs, timeoutMs - waitedMs));
  }
}

/**
 * The isolated-world probe half: the same snapshot fields the classifier reads, gathered
 * where page scripts cannot see the looking. Kept as a string because it runs through the
 * tab's debugger in the isolated world.
 */
export const botChallengeSnapshotExpression = `(() => {
  const clean = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
  const body = document.body;
  const text = clean(body ? body.innerText : "").slice(0, 20000);
  const heading = clean((document.querySelector("h1, h2") || {}).innerText || "");
  const navigation = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
  const status = navigation && typeof navigation.responseStatus === "number" ? navigation.responseStatus : null;
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 30 && r.height > 30 && getComputedStyle(el).visibility !== "hidden"; };
  return {
    url: location.href,
    title: document.title,
    heading,
    httpStatus: status,
    textLength: text.length,
    textSample: text.slice(0, 4000),
    metaRefresh: !!document.querySelector("meta[http-equiv=refresh i]"),
    challengeForm: !!document.querySelector("#challenge-form, #cf-challenge-running, .cf-browser-verification, #challenge-running, #cf-wrapper #challenge-stage"),
    captchaWidget: [...document.querySelectorAll("iframe")].some((f) => visible(f) && /recaptcha\\/(api2|enterprise)|hcaptcha\\.com|challenges\\.cloudflare\\.com|arkoselabs|funcaptcha|captcha-delivery\\.com/.test(f.src || "")) || !!document.querySelector("#px-captcha, .h-captcha, .g-recaptcha") || !!document.querySelector("[name='cf-turnstile-response'], [name='g-recaptcha-response'], [name='h-captcha-response']"),
    cookies: (() => { try { return document.cookie.slice(0, 8000); } catch { return ""; } })(),
    scripts: [...document.querySelectorAll("script[src], iframe[src]")].slice(0, 200).map((n) => n.src || "")
  };
})()`;

/** Probes the tab in its isolated world and classifies what stands there. Never throws. */
export async function probeBotChallenge(
  debuggee: chrome.debugger.Debuggee,
): Promise<BotChallenge> {
  const result = (await evalIsolated(
    debuggee,
    { expression: botChallengeSnapshotExpression, returnByValue: true, silent: true },
    { label: "botChallenge", ms: 2_000 },
  ).catch(() => undefined)) as { result?: { value?: BotChallengeSnapshot } } | undefined;
  const challenge = classifyBotChallenge(result?.result?.value ?? {});
  if (challenge.kind !== "none") noteChallengeSeen(debuggee.tabId);
  return challenge;
}
