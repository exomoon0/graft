import {
  clearCover,
  clearPasswords,
  scanFields,
  typeCodeBoxes,
  submitForm,
  typeInto,
  waitForChange,
  type SignInFields,
} from "./native-browser-signin-page.js";
import { rememberSecrets } from "./native-browser-secrets.js";
import { evictAutofillOverlayInTab } from "./native-browser-extension-overlay-runtime.js";
import { finishSignIn, markVaultFill, prepareSignIn } from "./native-browser-password-lock.js";
import { messagesSnapshot, waitForInboxCode } from "./native-browser-inbox-code.js";
import { chromeFill, inFront, isChromeFillStop } from "./native-browser-signin-chrome.js";
import { chooserShown, passAccountChooser } from "./native-browser-signin-chooser.js";
import { showAgentCaption } from "./native-browser-cursor.js";
import {
  checkStateInTab,
  clickOneTouchInTab,
  oneTouchShown,
  waitForCheck,
  type OneTouchOutcome,
} from "./native-browser-signin-check.js";
import {
  chooseMethod,
  savedMethods,
  signInByMethod,
  type AuthMethod,
  withChallengeMethod,
} from "./native-browser-signin-method.js";
import {
  forgetFormFrame,
  markSubmit,
  submitReacted,
  authErrorShown,
  type SubmitMark,
} from "./native-browser-signin-find.js";
import { bringTabToFront } from "./code-tab-front.js";
import { currentFocusPolicy } from "./engine-config.js";
import {
  noteVaultLoginRefused,
  vaultLoginRefused,
  vaultRefusalsReady,
  VAULT_REFUSED_DETAIL,
} from "./native-browser-signin-vault-guard.js";

// bu.signIn(): sign in to the page the agent is on with the login Chrome saved
// (accounts the agent made or the user granted it, kept in the OS keychain). The machine looks
// the login up by the tab's real address and Chrome profile; the engine types it into the page;
// the agent's code only ever gets the outcome below, never the password or the code. With no
// agent login for the site, Chrome's own saved password fills it instead.
// There is no approval step: calling bu.signIn() is the user's instruction to sign in.

export interface SignInResult {
  signedIn: boolean;
  site: string;
  provider?: string;
  account?: string;
  /** The sign-in method used (Graft remembers it per site). */
  method?: AuthMethod;
  /** For NEEDS_CODE: the second-step method the user picked on this site before. */
  challengeMethod?: string;
  /** With {bringToFront: true}: the tab's visibilityState before the opt-in switch to front. */
  previousVisibilityState?: string;
  /** A one-touch check was clicked once on the way: whether it let the form through. */
  check?: OneTouchOutcome;
  /** Why it stopped short: the agent decides what to do next (often bu.handoff). */
  reason?:
    /** The OS keychain cannot be reached (a headless box): hand the sign-in to the user. */
    | "KEYCHAIN_UNAVAILABLE"
    | "NO_SAVED_LOGIN"
    | "CHOOSE_ACCOUNT"
    | "NO_SIGN_IN_FORM"
    | "NEEDS_CODE"
    | "CAPTCHA"
    /** The site refused the saved login: it looks stale (changed or reset elsewhere). */
    | "SAVED_LOGIN_REJECTED"
    /** The form did not react to the submit: no new page, address or error (a captcha, a disabled button). */
    | "SUBMIT_NO_EFFECT"
    /** The form posts the login to another site: nothing was typed. */
    | "FOREIGN_FORM"
    /** The site wants approval on the user's phone or app, and none came within a minute. */
    | "APPROVE_ON_DEVICE"
    /** A boost or site script runs on this page and could read the password: nothing was typed. */
    | "PAGE_SCRIPTS"
    /** The site signs in only with a phone the agent cannot reach: hand it to the user. */
    | "PHONE_ONLY"
    /** Google sign-in: no Google button here, Google wants a password, or it never finished. */
    | "NO_GOOGLE_BUTTON"
    | "GOOGLE_SIGN_IN_NEEDED"
    | "GOOGLE_NO_EFFECT"
    /** A magic-link site: no sign-in link arrived in the Agent Inbox. */
    | "NO_VERIFY_LINK"
    /** The password manager's menu lists several accounts; choose one (hand-off choices). */
    | "CHOOSE_AUTOFILL_ACCOUNT"
    /** The filled username is not the requested account; nothing was submitted. */
    | "AUTOFILL_IDENTITY_MISMATCH";
  accounts?: string[];
  detail?: string;
  /** Where the filled login came from when Chrome's saved password path ran. */
  source?: "password-manager" | "chrome";
}

interface Login {
  id: string;
  name: string;
  username: string;
  password: string;
  hasTotp: boolean;
}

interface LoginAnswer {
  provider: string | null;
  error?: SignInResult["reason"];
  detail?: string;
  logins: Login[];
}

type Ask = (request: unknown) => Promise<unknown>;
type Inbox = { since: number; before: Set<string> };
interface Attempt {
  /** Chrome's saved login; none means it fills each screen with its own password. */
  login?: Login;
  ask: Ask;
  url: string;
  inbox: Inbox;
  /** The account the agent asked for, used to pick it on an account chooser. */
  account?: string | undefined;
  /** Set once the one-touch check got its one click: never a second. */
  check?: OneTouchOutcome;
  /** The caller already fronted this tab with {bringToFront: true}: Chrome's path must not front it again. */
  fronted?: boolean;
  /** Private human choice for a password manager's multi-account menu. */
  select?: (choices: string[], provider?: string) => Promise<string | undefined>;
  /** Where the last filled login came from. */
  source?: "password-manager" | "chrome";
}
const MAX_STAGES = 4;
const APPROVE_WAIT_MS = 60_000;

export async function signInToPage(
  tabId: number,
  options: {
    account?: unknown;
    method?: unknown;
    challenge?: unknown;
    bringToFront?: unknown;
    select?: (choices: string[], provider?: string) => Promise<string | undefined>;
  },
  ask: Ask,
): Promise<SignInResult> {
  try {
    const result = await signInOnce(tabId, options, ask);
    const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? "";
    return url ? await withChallengeMethod(result, ask, url, options.challenge) : result;
  } finally {
    forgetFormFrame(tabId);
  }
}

async function signInOnce(
  tabId: number,
  options: {
    account?: unknown;
    method?: unknown;
    bringToFront?: unknown;
    select?: (choices: string[], provider?: string) => Promise<string | undefined>;
  },
  ask: Ask,
): Promise<SignInResult> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url ?? "";
  const site = siteOf(url);
  if (!site) throw new Error("INVALID_TARGET: sign-in needs an http(s) page");
  const account = typeof options.account === "string" ? options.account : undefined;
  // Opt-in only: {bringToFront: true} shows the tab first and leaves it there for the
  // sign-in. Third-party password managers skip hidden tabs (visibilityState 'hidden'),
  // so without this the tab stays in the background and no manager offers autofill.
  // Absent or false, nothing here activates the tab: the sign-in runs exactly as before.
  let fronted = false;
  let previousVisibilityState: string | undefined;
  if (options.bringToFront === true) {
    const front = await bringTabToFront(
      { target: { tabId }, bringToFront: true },
      undefined,
      await currentFocusPolicy({ explicitForeground: true }),
    ).catch(() => undefined);
    fronted = front?.active === true;
    previousVisibilityState = front?.previousVisibilityState;
  }
  const seen = <T extends SignInResult>(result: T): T =>
    previousVisibilityState ? { ...result, previousVisibilityState } : result;
  // The site's saved method first: a passwordless site never hunts for a password field.
  const method = chooseMethod(await savedMethods(ask, url), account, options.method);
  if (method && method.authMethod !== "password") {
    const done = await signInByMethod(tabId, method, { site, url, ask });
    if (done) return seen(done);
  }
  // Texts already in Google Messages before signing in, so only a code sent now counts.
  const inbox: Inbox = { since: Date.now(), before: await messagesSnapshot() };
  const select = options.select;
  const answer = (await ask({ credential: "login", url, ...(account ? { account } : {}) })) as
    LoginAnswer | undefined;
  const chosen = pickLogin(site, answer, account);
  if (!("login" in chosen))
    return seen(
      CHROME_FALLBACK.has(chosen.reason)
        ? await signInWithChrome(
            tabId,
            { ask, url, inbox, account, fronted, ...(select ? { select } : {}) },
            chosen,
          )
        : chosen,
    );
  const { login, provider } = chosen;
  const base = { site, provider, account: login.username || login.name };
  // Lockout avoidance: a vault login this site already refused on this tab is
  // never typed again; typing it twice only risks the account.
  await vaultRefusalsReady();
  if (vaultLoginRefused(tabId, provider, site, base.account))
    return seen({
      ...base,
      signedIn: false,
      reason: "SAVED_LOGIN_REJECTED",
      detail: VAULT_REFUSED_DETAIL,
    });
  const scripts = await prepareSignIn(tabId, url);
  if (scripts)
    return seen({ ...base, signedIn: false, reason: "PAGE_SCRIPTS", detail: scripts.join(", ") });
  rememberSecrets([login.password]);
  markVaultFill(tabId);
  const result = await fill(
    tabId,
    { login, ask, url, inbox, account, ...(select ? { select } : {}) },
    base,
  );
  if (result.reason === "SAVED_LOGIN_REJECTED")
    noteVaultLoginRefused(tabId, provider, site, base.account);
  if (result.signedIn) await finishSignIn(tabId);
  return seen(result);
}

/** No agent login for the site: Chrome's own saved passwords get a turn. */
const CHROME_FALLBACK = new Set<SignInResult["reason"]>(["KEYCHAIN_UNAVAILABLE", "NO_SAVED_LOGIN"]);

async function signInWithChrome(
  tabId: number,
  attempt: Attempt,
  missed: SignInResult,
): Promise<SignInResult> {
  const base = { site: missed.site, provider: "chrome" };
  const scripts = await prepareSignIn(tabId, attempt.url);
  if (scripts)
    return { ...base, signedIn: false, reason: "PAGE_SCRIPTS", detail: scripts.join(", ") };
  markVaultFill(tabId);
  // Already fronted by the caller's {bringToFront: true}: fronting again would be a second
  // activation of the same tab, so the fill just runs where the tab already is.
  const result = attempt.fronted
    ? await fill(tabId, attempt, base)
    : await inFront(tabId, () => fill(tabId, attempt, base));
  if (result.reason === "NO_SAVED_LOGIN")
    // No saved login for the site: answer as before.
    return {
      ...missed,
      detail: [missed.detail, "Chrome has no saved password for this site either"]
        .filter(Boolean)
        .join("; "),
    };
  if (result.signedIn) await finishSignIn(tabId);
  return result;
}

function pickLogin(
  site: string,
  answer: LoginAnswer | undefined,
  account: string | undefined,
): SignInResult | { login: Login; provider: string } {
  if (!answer || answer.error || !answer.provider)
    return {
      signedIn: false,
      site,
      reason: answer?.error ?? "NO_SAVED_LOGIN",
      ...(answer?.detail ? { detail: answer.detail } : {}),
    };
  // The same account saved twice (two keychain rows) is one choice, never a question.
  const logins = uniqueLogins(answer.logins);
  const [first, ...rest] = logins;
  if (!first) return { signedIn: false, site, provider: answer.provider, reason: "NO_SAVED_LOGIN" };
  if (rest.length && !account)
    return {
      signedIn: false,
      site,
      provider: answer.provider,
      reason: "CHOOSE_ACCOUNT",
      accounts: logins.map((login) => login.username || login.name),
    };
  return { login: first, provider: answer.provider };
}

function uniqueLogins<T extends { username?: string; name?: string }>(logins: readonly T[]): T[] {
  const seen = new Set<string>();
  return logins.filter((login) => {
    const key = (login.username || login.name || "").trim().toLowerCase();
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type Base = Pick<SignInResult, "site" | "provider" | "account">;

function hasForm(fields: SignInFields | undefined): fields is SignInFields {
  return Boolean(fields && (fields.user || fields.password || fields.code));
}

const FORM_WAIT_MS = 8_000;

/**
 * A page still drawing its form (an app that renders after load), or a Cloudflare / reCAPTCHA
 * one-touch check standing in front of it (AniList): the check gets its one human-like click,
 * then the form gets a few seconds to appear. Only a check that blocks the form is clicked here.
 */
async function formBehindCheck(tabId: number, attempt: Attempt): Promise<SignInFields | undefined> {
  const deadline = Date.now() + FORM_WAIT_MS;
  while (Date.now() < deadline) {
    if (!attempt.check && (await oneTouchShown(tabId))) await passCheck(tabId, attempt);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const fields = await scanFields(tabId);
    if (hasForm(fields)) return fields;
  }
  return undefined;
}

/** The sign-in form, after getting past an account chooser when one stands in front of it. */
async function openForm(
  tabId: number,
  attempt: Attempt,
  base: Base,
): Promise<SignInFields | SignInResult> {
  const fields = await scanFields(tabId);
  if (hasForm(fields)) return fields;
  const chooser = await passAccountChooser(tabId, attempt.account ?? attempt.login?.username);
  if (chooser.kind === "choose")
    return {
      ...base,
      signedIn: false,
      reason: "CHOOSE_ACCOUNT",
      accounts: chooser.accounts,
      detail: "the page lists remembered accounts: call bu.signIn({account}) with one of them",
    };
  if (chooser.kind === "picked") {
    if (!base.account && chooser.account) base.account = chooser.account;
    if (hasForm(chooser.fields)) return chooser.fields;
    // Picking the account signed straight in (the session was still good).
    if (!(await chooserShown(tabId))) return { ...base, signedIn: true };
  }
  return (
    (await formBehindCheck(tabId, attempt)) ?? {
      ...base,
      signedIn: false,
      reason: "NO_SIGN_IN_FORM",
    }
  );
}

async function fill(tabId: number, attempt: Attempt, base: Base): Promise<SignInResult> {
  const opened = await openForm(tabId, attempt, base);
  if ("signedIn" in opened) return opened;
  let fields: SignInFields | undefined = opened;
  if (fields.foreign)
    return { ...base, signedIn: false, reason: "FOREIGN_FORM", detail: fields.foreign };
  let mark: SubmitMark | undefined;
  for (let stage = 0; stage < MAX_STAGES && fields; stage++) {
    mark = await markSubmit(tabId);
    const stop = attempt.login
      ? await step(tabId, fields, attempt, attempt.login)
      : await chromeStep(tabId, fields, attempt, base);
    if (stop)
      return typeof stop === "string" ? { ...base, signedIn: false, reason: stop } : stop;
    if (!(fields.user || fields.password || fields.code)) break;
    let next = await waitForChange(tabId, fields);
    if (next?.approve) next = await waitForChange(tabId, next, APPROVE_WAIT_MS);
    if (!next || sameForm(fields, next)) break;
    fields = next;
  }
  const result = await outcome(tabId, fields, base, mark, attempt);
  const sourced = attempt.source ? { ...result, source: attempt.source } : result;
  return attempt.check && attempt.check !== "none"
    ? { ...sourced, check: attempt.check }
    : sourced;
}

/**
 * A field under an overlay: a password manager's menu inside a closed shadow root or extension
 * frame is evicted on the protocol first (#535), then a cookie/promo banner the page can see is
 * cleared as before. The eviction reports what it found; it never clicks the page to dismiss.
 */
async function clearSignInObstruction(tabId: number): Promise<void> {
  const evicted = await evictAutofillOverlayInTab(tabId).catch(() => undefined);
  if (evicted?.evicted && evicted.detected.present) return;
  await clearCover(tabId);
}

/** One screen of a sign-in: username, then password, then a one-time code, as the site asks. */
async function step(
  tabId: number,
  fields: SignInFields,
  attempt: Attempt,
  login: Login,
): Promise<SignInResult["reason"] | undefined> {
  if (fields.captcha && !(await passCheck(tabId, attempt))) return "CAPTCHA";
  if (fields.foreign) return "FOREIGN_FORM";
  if (fields.covered || fields.autofill) await clearSignInObstruction(tabId);
  if (fields.code) return enterCode(tabId, attempt, fields.codeBoxes ?? 0);
  if (fields.user && login.username && fields.userValue !== login.username)
    await typeInto(tabId, "user", login.username);
  if (fields.password) await typeInto(tabId, "password", login.password);
  if (fields.challenge) await waitForCheck(() => checkStateInTab(tabId));
  if (fields.user || fields.password) await submitForm(tabId);
  return undefined;
}

/** One screen filled from Chrome's saved passwords; the account is what Chrome put in the field. */
async function chromeStep(
  tabId: number,
  fields: SignInFields,
  attempt: Attempt,
  base: Base,
): Promise<SignInResult | SignInResult["reason"] | undefined> {
  if (fields.captcha && !(await passCheck(tabId, attempt))) return "CAPTCHA";
  if (fields.foreign) return "FOREIGN_FORM";
  if (fields.covered || fields.autofill) await clearSignInObstruction(tabId);
  if (fields.code) return enterCode(tabId, attempt, fields.codeBoxes ?? 0);
  // A screen with nothing to sign in to (the page after signing in) is done, not a miss.
  if (!(fields.user || fields.password)) return undefined;
  const wanted = base.account ?? attempt.account;
  const filled = await chromeFill(tabId, fields, {
    ...(wanted ? { account: wanted } : {}),
    ...(attempt.select ? { select: attempt.select } : {}),
  });
  if (!filled) return "NO_SAVED_LOGIN";
  if (isChromeFillStop(filled)) {
    if (filled.reason === "CHOOSE_ACCOUNT")
      return {
        ...base,
        signedIn: false,
        reason: "CHOOSE_AUTOFILL_ACCOUNT",
        ...(filled.accounts?.length ? { accounts: filled.accounts } : {}),
        ...(filled.provider ? { provider: filled.provider } : {}),
        detail:
          filled.detail ??
          "the password manager lists several accounts: call bu.signIn({account}) with one of them",
      };
    return {
      ...base,
      signedIn: false,
      reason: "AUTOFILL_IDENTITY_MISMATCH",
      ...(filled.account ? { account: filled.account } : {}),
      ...(filled.provider ? { provider: filled.provider } : {}),
      ...(filled.detail ? { detail: filled.detail } : {}),
    };
  }
  if (filled.source) attempt.source = filled.source;
  const user = filled.fields.userValue || fields.userValue;
  if (user && !base.account) base.account = user;
  if (!filled.submitted) await submitForm(tabId);
  return undefined;
}

/**
 * One human-like click on a one-touch check (Turnstile, a reCAPTCHA checkbox) holding the form
 * back; true once it passed. Only ever once per sign-in, and never on a puzzle.
 */
async function passCheck(tabId: number, attempt: Attempt): Promise<boolean> {
  if (attempt.check) return attempt.check === "passed";
  attempt.check = await clickOneTouchInTab(tabId).catch((): OneTouchOutcome => "none");
  return attempt.check === "passed";
}

/** The saved authenticator code, else one the site just sent to the user's email or phone. */
async function oneTimeCode(tabId: number, attempt: Attempt): Promise<string | undefined> {
  const { login, ask, url, inbox } = attempt;
  if (login?.hasTotp && login.id) {
    const reply = (await ask({ credential: "totp", url, id: login.id })) as {
      code?: string | null;
    };
    if (reply?.code) return reply.code;
  }
  const site = siteOf(url);
  if (!site) return undefined;
  showAgentCaption({ tabId }, `Waiting for code from ${brandName(site)}`);
  return (await waitForInboxCode(site, inbox))?.code;
}

/** The first source that finds something; undefined once every source has given up. */
export function firstFound<T>(sources: Promise<T | undefined>[]): Promise<T | undefined> {
  return new Promise((resolve) => {
    let left = sources.length;
    const missed = () => {
      left -= 1;
      if (left <= 0) resolve(undefined);
    };
    if (!left) resolve(undefined);
    for (const source of sources)
      void source.then((value) => (value ? resolve(value) : missed()), missed);
  });
}

/** "GitHub" for github.com: the name the cursor's pill uses while it waits for a code. */
export function brandName(site: string): string {
  const parts = site.split(".");
  const name =
    (parts.length > 2 && (parts.at(-2) ?? "").length <= 3 ? parts.at(-3) : parts.at(-2)) ?? site;
  const known: Record<string, string> = {
    github: "GitHub",
    gitlab: "GitLab",
    linkedin: "LinkedIn",
    paypal: "PayPal",
  };
  return known[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

export async function typeCode(tabId: number, code: string, boxes: number): Promise<void> {
  rememberSecrets([code]);
  if (boxes) await typeCodeBoxes(tabId, code, boxes);
  else await typeInto(tabId, "code", code);
  await submitForm(tabId);
}

async function enterCode(
  tabId: number,
  attempt: Attempt,
  boxes: number,
): Promise<SignInResult["reason"] | undefined> {
  const code = await oneTimeCode(tabId, attempt);
  if (!code) return "NEEDS_CODE";
  await typeCode(tabId, code, boxes);
  return undefined;
}

/** What a challenge that swallowed the submit needs from the agent. */
export function captchaDetail(challenge: string, check?: OneTouchOutcome): string {
  // Same rule as the challenge notes: the agent tries a check itself (up to 3 tries) before it
  // hands off; this line never sends it straight to the user.
  const tries =
    "try passing it yourself first (up to 3 tries: page.widgetShot() or page.screenshot() to see it, then clicks, drags or typing; a refresh or an audio challenge for an easier one), then bu.signIn() again; only if it still stays, bu.handoff(message, {wait: true})";
  if (/puzzle/.test(challenge) || check === "puzzle")
    return `the page shows ${challenge}; ${tries}`;
  if (check && check !== "none")
    return `the page shows ${challenge}; bu.signIn() already clicked it once and it did not clear: ${tries}`;
  return `the page shows ${challenge}; click it once like a person (page.clickAt) and ${tries}`;
}

const NO_EFFECT = "the form didn't react; check for a captcha or a disabled button";

/** A submit a one-touch check swallowed: one click on it, then the same submit once more. */
async function resubmitPastCheck(
  tabId: number,
  now: SignInFields | undefined,
  mark: SubmitMark | undefined,
  attempt: Attempt,
): Promise<SignInFields | undefined> {
  if (!now?.password || !now.challenge || attempt.check || !mark) return now;
  if (await submitReacted(tabId, mark)) return now;
  if (!(await passCheck(tabId, attempt))) return now;
  await submitForm(tabId);
  return (await waitForChange(tabId, now)) ?? (await scanFields(tabId)) ?? now;
}

async function outcome(
  tabId: number,
  last: SignInFields | undefined,
  base: Base,
  mark: SubmitMark | undefined,
  attempt: Attempt,
): Promise<SignInResult> {
  const now = await resubmitPastCheck(tabId, (await scanFields(tabId)) ?? last, mark, attempt);
  if (now?.captcha) return { ...base, signedIn: false, reason: "CAPTCHA" };
  if (now?.approve) return { ...base, signedIn: false, reason: "APPROVE_ON_DEVICE" };
  if (now?.code) return { ...base, signedIn: false, reason: "NEEDS_CODE" };
  if (now?.password) {
    const reacted = !mark || (await submitReacted(tabId, mark));
    await clearPasswords(tabId);
    await keepEmail(tabId, now.userValue);
    if (reacted) return { ...base, signedIn: false, reason: "SAVED_LOGIN_REJECTED" };
    return now.challenge
      ? {
          ...base,
          signedIn: false,
          reason: "CAPTCHA",
          detail: captchaDetail(now.challenge, attempt.check),
        }
      : { ...base, signedIn: false, reason: "SUBMIT_NO_EFFECT", detail: NO_EFFECT };
  }
  return refusedOrSignedIn(tabId, base, mark, now?.userValue);
}

/**
 * No password field is left, but a page that reloads its form after a wrong password shows
 * "This password is incorrect" only once it is back: that is a refusal, never signedIn: true.
 */
async function refusedOrSignedIn(
  tabId: number,
  base: Base,
  mark: SubmitMark | undefined,
  userValue: string | undefined,
): Promise<SignInResult> {
  const refused = await authErrorShown(tabId, mark);
  if (!refused) return { ...base, signedIn: true };
  await clearPasswords(tabId);
  if (userValue) await keepEmail(tabId, userValue);
  return { ...base, signedIn: false, reason: "SAVED_LOGIN_REJECTED", detail: refused };
}

/**
 * After a failed sign-in the page is reloaded (it may still hold the password in memory), and the
 * email it showed goes back in its field: only the password is ever cleared.
 */
async function keepEmail(tabId: number, email: string): Promise<void> {
  await finishSignIn(tabId);
  if (!email) return;
  const fields = await scanFields(tabId);
  if (fields?.user && !fields.userValue) await typeInto(tabId, "user", email);
}

function sameForm(a: SignInFields, b: SignInFields): boolean {
  return a.url === b.url && a.password === b.password && a.code === b.code && a.user === b.user;
}

function siteOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/**
 * bu.fillCode(): types a code the site just sent by email or text into the page's code field and
 * submits it. Agent code learns only whether it worked and where the code came from: the user's
 * own signed-in webmail (Gmail, Outlook, Proton) or Google Messages. Graft keeps no mailbox
 * credentials.
 */
export async function fillCodeOnPage(
  tabId: number,
  options: { waitMs?: unknown },
): Promise<{ filled: boolean; from?: string; reason?: "NO_CODE_FIELD" | "NO_CODE" }> {
  const fields = await scanFields(tabId);
  const site = fields ? siteOf(fields.url) : undefined;
  if (!fields?.code || !site) return { filled: false, reason: "NO_CODE_FIELD" };
  const waitMs = Number(options.waitMs) || 90_000;
  const since = Date.now() - 180_000;
  showAgentCaption({ tabId }, `Waiting for code from ${brandName(site)}`);
  const read = await waitForInboxCode(site, { since, waitMs });
  const found = read.code ? { code: read.code, from: read.from } : undefined;
  if (!found) return { filled: false, reason: "NO_CODE" };
  await typeCode(tabId, found.code, fields.codeBoxes ?? 0);
  return { filled: true, from: found.from };
}
