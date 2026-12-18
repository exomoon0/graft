import { evalIsolated } from "./cdp/isolated-world.js";
import { send } from "./cdp/send.js";
import { onEngineInstall } from "./native-engine-install.js";
import { onNode } from "./native-browser-dom.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { engineDebug } from "./native-debug-log.js";
import { linkedSiteOf } from "./native-browser-linked-site.js";
import { SessionMap } from "./native-session-map.js";

// Tracks form and submission metadata only. Chrome owns password saving and autofill.
export interface VaultForm {
  url: string;
  site: string;
  hasPassword: boolean;
  passwordFilled?: boolean;
  username: string;
  signup: boolean;
  /** The page says the password was refused (an alert naming a wrong or expired password). */
  refused?: boolean;
  /**
   * With the password field gone, the page is still a later step of the same sign-up (an unsolved
   * captcha, or a register form asking for a username or name with a Create account button), so
   * the account does not exist yet. A code or email-check step is not this: the account is made.
   */
  signupStep?: boolean;
  /** A captcha or bot-check page is still showing: the site has not taken the form. */
  challenge?: boolean;
  /** A sign-up waits on an emailed code or link: saved once that step goes through. */
  pending?: boolean;
  /** Still loading, or a blank page mid-way through a redirect chain: not the final answer. */
  loading?: boolean;
}

export interface VaultCandidate extends VaultForm {
  source: "agent" | "user";
  at: number;
  /** The site this sign-up was reached from that signs in through this one (IMDb via Amazon). */
  linkedFrom?: string;
  /** The form went through to an email or code step: saved once bu.openVerifyLink/fillCode finish it. */
  awaitingVerify?: boolean;
}

export type VaultAsk = (request: unknown) => Promise<unknown>;

// Kept across service worker restarts, so a login made just before one is still saved.
const candidates = new SessionMap<VaultCandidate>("graft-vault-form-metadata");
const MAX_AGE = 15 * 60_000;
const NEVER_SAVE = "vault-never-save";

/** Sites the user told Graft never to save passwords for. */
export async function vaultNeverSaveSites(): Promise<string[]> {
  const saved = (await chrome.storage.local.get(NEVER_SAVE).catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return Array.isArray(saved[NEVER_SAVE])
    ? (saved[NEVER_SAVE] as unknown[]).map(String).filter(Boolean)
    : [];
}

async function neverSave(site: string): Promise<boolean> {
  const host = site.toLowerCase().replace(/^www\./, "");
  return (await vaultNeverSaveSites()).some(
    (entry) => host === entry || host.endsWith("." + entry),
  );
}

const PROBE = `(() => {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const fields = [...document.querySelectorAll("input")].filter(shown);
  const password = fields.find((el) => el.type === "password");
  const site = location.hostname.replace(/^www\\./, "");
  // A refusal is written as text near the form: an alert, an error box, or a plain line of the
  // page ("Incorrect code. Try again."). Only short text that is not a link or button counts, so
  // a "Didn't get it? Try again" resend link on a good code step is not read as an error.
  const interactive = (el) => el.closest("a, button, [role=button], [role=link]");
  const inline = new Set(["SPAN", "STRONG", "B", "I", "EM", "BR", "A", "SMALL", "LABEL", "CODE", "U"]);
  const leaf = (el) => [...el.children].every((child) => inline.has(child.tagName));
  const ownText = (el) => [...el.childNodes]
    .filter((node) => !(node.nodeType === 1 && /^(A|BUTTON)$/.test(node.tagName)))
    .map((node) => node.textContent || "").join(" ").replace(/\\s+/g, " ").trim();
  // Cheap text test first: styles are only read for the few elements whose words match.
  const REFUSAL = /(wrong|incorrect|invalid|not valid|doesn.?t match|didn.?t match|not match|try again|expired|too weak|not strong|already (?:used|registered)|too many (?:attempts|tries|requests))/i;
  const says = (el, max) => {
    const text = ownText(el);
    return Boolean(text) && text.length <= max && REFUSAL.test(text) && shown(el) && !interactive(el);
  };
  // A later step of a sign-up: an unsolved captcha, or (with no code field) a register page that
  // still asks for names with a Create account / Next button.
  const signupStep = () => {
    const code = fields.some((el) => el.autocomplete === "one-time-code" || el.maxLength === 1 ||
      /\\b(otp|code|pin|token|verif)/i.test([el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" ")));
    if (code) return false;
    const frames = [...document.querySelectorAll("iframe")].filter(shown).map((el) => el.src || "");
    const response = [...document.querySelectorAll('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')];
    if (frames.some((src) => /recaptcha|hcaptcha|challenges\\.cloudflare|arkoselabs|funcaptcha/.test(src)) && response.some((el) => !el.value)) return true;
    if (!/(sign ?up|register|create.?account|join)/i.test(document.title + " " + location.pathname)) return false;
    const asks = fields.some((el) => ["text", "email", "tel", ""].includes(el.type) &&
      /user|name|nick|handle|birth|country/i.test([el.name, el.id, el.placeholder, el.autocomplete].join(" ")));
    const buttons = [...document.querySelectorAll("button, input[type=submit], [role=button]")].filter(shown);
    return asks && buttons.some((el) => /^(create (my )?account|sign ?up|register|join|next|continue)\\b/i.test((el.textContent || el.value || "").trim()));
  };
  // A bot check still on screen (a captcha widget, Fastly's or Cloudflare's challenge page): the
  // site has not taken the form yet, whatever the URL says.
  const challenge = () => {
    if (/client challenge|just a moment|attention required|security check|captcha|are you (a )?(human|robot)/i.test(document.title)) return true;
    const frames = [...document.querySelectorAll("iframe")].filter(shown).map((el) => el.src || "");
    if (frames.some((src) => /recaptcha|hcaptcha|challenges\\.cloudflare|arkoselabs|funcaptcha|captcha/i.test(src))) {
      const response = [...document.querySelectorAll('[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]')];
      if (!response.length || response.some((el) => !el.value)) return true;
    }
    const named = [...document.querySelectorAll("img, [aria-label], [role=group]")].filter(shown)
      .some((el) => /captcha/i.test([el.getAttribute("alt"), el.getAttribute("aria-label")].join(" ")));
    if (named) return true;
    const HUMAN = /(verify (that )?you are (a )?human|enter the characters (seen|shown)|i.?m not a robot|complete the security check)/i;
    return [...document.querySelectorAll("p, span, div, h1, h2, h3, label, legend")].some((el) => leaf(el) && shown(el) && ownText(el).length <= 200 && HUMAN.test(ownText(el)));
  };
  // A sign-up waiting on the user's email or phone: a code field, or a "check your email" wall.
  // The account is not usable until that step is done.
  const pending = () => {
    const code = fields.some((el) => el.autocomplete === "one-time-code" || el.maxLength === 1 ||
      /\\b(otp|code|pin|token|verif)/i.test([el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" ")));
    if (code) return true;
    const WALL = /(check your (e-?mail|inbox)|confirm your e-?mail|verify your e-?mail|activate your account|(we.?ve|we have) sent (you )?an? (confirmation|verification|activation)|sent an? (confirmation|verification|activation) (e-?mail|link|code)|to finish creating your)/i;
    if (WALL.test(document.title) || /verification (is )?pending|verify (your )?account/i.test(document.title)) return true;
    return [...document.querySelectorAll("p, span, div, h1, h2, h3, h4, li")].some((el) => leaf(el) && shown(el) && ownText(el).length <= 300 && WALL.test(ownText(el)));
  };
  const refused =
    [...document.querySelectorAll("[role=alert], [aria-live], [data-error], [class*=error i], [id*=error i], [class*=invalid i]")].some((el) => says(el, 300)) ||
    [...document.querySelectorAll("p, span, div, h1, h2, h3, h4, li")].some((el) => leaf(el) && says(el, 200));
  if (!password) return {url: location.href, site, hasPassword: false, username: "", signup: false, refused, signupStep: signupStep(), challenge: challenge(), pending: pending(), loading: document.readyState !== "complete" || !((document.body && document.body.innerText) || "").trim()};
  const form = password.form || password.closest("form");
  const inputs = [...(form || document).querySelectorAll("input")];
  // A sign-up with its own username field (npm: "Username" beside "Email address") signs in with
  // that username, so it is kept over the email. Labels count: npm's field is just name="name".
  const words = (el) => [el.name, el.id, el.placeholder, el.getAttribute("aria-label"), ...[...(el.labels || [])].map((l) => l.textContent)].join(" ");
  const texty = (el) => el !== password && ["text", "email", "tel", ""].includes(el.type);
  // Only a username field on screen: a multi-step form (Chess.com) keeps the next step's field,
  // pre-filled with a random suggestion, hidden in the same form.
  const named = inputs.find((el) => texty(el) && shown(el) && el.type !== "email" && el.value && !el.value.includes("@") &&
    (el.autocomplete === "username" || /\\buser.?name\\b/i.test(words(el))));
  const user = named || inputs.find((el) => texty(el) && shown(el) &&
    (/username|email/.test(el.autocomplete) || el.type === "email" || /user|email|login|account|identifier|phone|mobile/i.test(words(el))));
  const signup = password.autocomplete === "new-password" ||
    inputs.some((el) => el !== password && el.type === "password" && el.autocomplete === "new-password") ||
    Boolean(/(sign ?up|register|create account|join)/i.test(document.title + " " + location.pathname));
  return {url: location.href, site, hasPassword: true, passwordFilled: Boolean(password.value), username: user ? user.value || "" : "", signup, refused};
})()`;

/** Records the values in a password field the agent just filled. */
export async function noteVaultFill(debuggee: chrome.debugger.Debuggee, id: number): Promise<void> {
  if (debuggee.tabId === undefined) return;
  const form = await onNode<VaultForm | null>(debuggee, id, vaultFieldInfo).catch(() => null);
  if (!form) {
    const typed = await onNode<Identity | null>(debuggee, id, identityInfo).catch(() => null);
    if (typed) identities.set(debuggee.tabId, { ...typed, at: Date.now() });
    return;
  }
  if (form.hasPassword && form.passwordFilled)
    rememberVaultCandidate(debuggee.tabId, form, "agent");
  await dismissPasswordUi(debuggee);
}

/**
 * Chrome's password bubble can sit over the page when the window is in front and swallow the
 * next click. Blur the field before that click. Do not send Escape or any other key: the page
 * sees it, and sign-up forms often live in a modal that Escape closes.
 */
export async function dismissPasswordUi(debuggee: chrome.debugger.Debuggee): Promise<void> {
  if (debuggee.tabId === undefined || !vaultCandidate(debuggee.tabId)) return;
  await evalIsolated(
    debuggee,
    { expression: "document.activeElement&&document.activeElement.blur()", silent: true },
    { label: "dismissPasswordUi", ms: 1_000 },
  ).catch(() => undefined);
}

const FOCUS_FILLED_PASSWORD = `(() => {
  const active = document.activeElement;
  const role = active && active.getAttribute ? active.getAttribute("role") || "" : "";
  const editable = active && (
    active.isContentEditable ||
    active.tagName === "INPUT" || active.tagName === "TEXTAREA" ||
    active.tagName === "SELECT" || active.tagName === "BUTTON" ||
    /^(button|textbox|searchbox|combobox)$/.test(role)
  );
  if (editable) return false;
  const field = [...document.querySelectorAll("input[type=password]")].find((el) => el.value);
  if (!field) return false;
  field.focus();
  return true;
})()`;

/**
 * A password fill blurs the field so Chrome's bubble cannot cover the next click. That also
 * takes focus off the field, and Enter on the page then submits nothing. Put focus back when
 * nothing else is focused, so the caller's Enter key does what it does on any focused field.
 */
export async function focusFilledPassword(debuggee: chrome.debugger.Debuggee): Promise<void> {
  if (debuggee.tabId === undefined || !vaultCandidate(debuggee.tabId)) return;
  await evalIsolated(
    debuggee,
    { expression: FOCUS_FILLED_PASSWORD, silent: true },
    { label: "focusFilledPassword", ms: 1_000 },
  ).catch(() => undefined);
}

function vaultFieldInfo(this: HTMLInputElement): VaultForm | null {
  if (this.type !== "password") return null;
  const form = this.form || this.closest("form");
  const inputs = [...(form || document).querySelectorAll("input")];
  const words = (el: HTMLInputElement) =>
    [
      el.name,
      el.id,
      el.placeholder,
      el.getAttribute("aria-label"),
      ...[...(el.labels ?? [])].map((label) => label.textContent),
    ].join(" ");
  const texty = (el: HTMLInputElement) =>
    el !== this && ["text", "email", "tel", ""].includes(el.type);
  // A real username field (npm's "Username", name="name") is what the site signs in with.
  const shown = (el: HTMLInputElement) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return (
      box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none"
    );
  };
  // Only a username field on screen: a hidden one is a later step's random suggestion.
  const named = inputs.find(
    (el) =>
      texty(el) &&
      shown(el) &&
      el.type !== "email" &&
      Boolean(el.value) &&
      !el.value.includes("@") &&
      (el.autocomplete === "username" || /\buser.?name\b/i.test(words(el))),
  );
  const user =
    named ??
    inputs.find(
      (el) =>
        texty(el) &&
        shown(el) &&
        (/username|email/.test(el.autocomplete) ||
          el.type === "email" ||
          /user|email|login|account|identifier|phone|mobile/i.test(words(el))),
    );
  const signup =
    this.autocomplete === "new-password" ||
    inputs.some(
      (el) => el !== this && el.type === "password" && el.autocomplete === "new-password",
    ) ||
    /(sign ?up|register|create account|join)/i.test(document.title + " " + location.pathname);
  return {
    url: location.href,
    site: location.hostname.replace(/^www\./, ""),
    hasPassword: true,
    passwordFilled: Boolean(this.value),
    username: user ? user.value || "" : "",
    signup,
  };
}

interface Identity {
  site: string;
  value: string;
}

// The email or username the agent last typed per tab. Sign-ups that ask for it on one screen
// and the password on the next (X, Google) show no username beside the password, and a login
// saved without one cannot sign in later.
const identities = new SessionMap<Identity & { at: number }>("graft-vault-identities");

function identityInfo(this: HTMLInputElement): Identity | null {
  if (!["text", "email", "tel", ""].includes(this.type) || !this.value) return null;
  const named = /user|email|login|account|identifier|phone|mobile/i.test(
    [this.name, this.id, this.placeholder, this.getAttribute("aria-label") ?? ""].join(" "),
  );
  if (!(this.type === "email" || /username|email/.test(this.autocomplete) || named)) return null;
  return { site: location.hostname.replace(/^www\./, ""), value: this.value };
}

/** The identity typed earlier on the same site in this tab, for a form that shows none. */
export function earlierIdentity(tabId: number, site: string): string {
  const typed = identities.get(tabId);
  if (!typed || typed.site !== site || Date.now() - typed.at > MAX_AGE) return "";
  return typed.value;
}

/**
 * The username a login is saved under. A form read with none (bu.newPassword() filled the
 * password before the username was typed, as on CodePen) takes the one the agent typed after.
 */
export function finalUsername(tabId: number, candidate: VaultCandidate): string {
  if (candidate.username) return candidate.username;
  const typed = identities.get(tabId);
  if (typed && typed.site === candidate.site && typed.at >= candidate.at) return typed.value;
  return earlierIdentity(tabId, candidate.site);
}

export function rememberVaultCandidate(
  tabId: number,
  form: VaultForm,
  source: "agent" | "user",
): void {
  if (!form.hasPassword || !form.passwordFilled) return;
  const username = form.username || earlierIdentity(tabId, form.site);
  const linkedFrom = linkedSiteOf(tabId, form.url);
  candidates.set(tabId, {
    url: form.url,
    site: form.site,
    hasPassword: form.hasPassword,
    passwordFilled: form.passwordFilled,
    signup: form.signup,
    username,
    source,
    at: Date.now(),
    ...(linkedFrom ? { linkedFrom } : {}),
  });
}

export function forgetVaultCandidate(tabId: number): void {
  candidates.delete(tabId);
}

export function vaultCandidate(tabId: number): VaultCandidate | undefined {
  const candidate = candidates.get(tabId);
  if (!candidate) return undefined;
  if (Date.now() - candidate.at > MAX_AGE) {
    candidates.delete(tabId);
    return undefined;
  }
  return candidate;
}

/** Reads the current password form without printing or returning its value to agent code. */
export async function probeVaultForm(tabId: number): Promise<VaultForm | undefined> {
  const value = await withBrowserDebugger(tabId, (debuggee) =>
    evalIsolated(
      debuggee,
      { expression: PROBE, returnByValue: true, silent: true },
      { label: "probeVaultForm", ms: 5_000 },
    ),
  );
  const form = (value as { result?: { value?: VaultForm } } | undefined)?.result?.value;
  return form && typeof form === "object" ? form : undefined;
}

/** Before a click, keep a password typed without a fill: by the agent's keyboard or a person. */
export async function captureTypedPassword(tabId: number): Promise<void> {
  await candidates.ready;
  if (vaultCandidate(tabId)) return;
  const form = await probeVaultForm(tabId).catch(() => undefined);
  if (form?.hasPassword && form.passwordFilled) rememberVaultCandidate(tabId, form, "agent");
}

const SUBMIT_SETTLE_MS = 3000;
// A sign-up's submit often runs a slow redirect chain (Cloudflare's dashboard, Backloggd's
// confirm page, Discogs' login → accounts hop): read the page it lands on, not a page mid-way.
const SIGNUP_SETTLE_MS = 10_000;
const CONFIRM_MS = 2000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Not the page's final answer yet: between documents, still loading, or still on the form. */
function stillSettling(form: VaultForm | undefined): boolean {
  return (
    form === undefined || form.hasPassword || Boolean(form.signupStep) || Boolean(form.loading)
  );
}

/**
 * A sign-up's landing page, watched a moment longer: a "check your email" wall drawn late holds
 * the save. Undefined when the page went back to settling (it navigated again).
 */
async function confirmLanding(
  probe: () => Promise<VaultForm | undefined>,
  until: number,
): Promise<VaultForm | undefined> {
  let last: VaultForm | undefined;
  while (Date.now() < until) {
    await sleep(250);
    last = await probe();
    if (!last || stillSettling(last)) return undefined;
    if (last.pending || last.challenge) return last;
  }
  return last;
}

/**
 * The password form after a submit. Sites take a couple of seconds to move on, and reading it at
 * once took a slow success for a refusal, so the login was never saved. A sign-up reads the
 * landing page twice, so a "check your email" wall drawn a moment later still holds the save.
 */
async function formAfterSubmit(tabId: number, signup = false): Promise<VaultForm | undefined> {
  const deadline = Date.now() + (signup ? SIGNUP_SETTLE_MS : SUBMIT_SETTLE_MS);
  const probe = () => probeVaultForm(tabId).catch(() => undefined);
  let form = await probe();
  for (;;) {
    // A refusal named beside the form is final: no need to wait out a slow site's silence.
    if (form?.hasPassword && form.refused) return form;
    if (Date.now() >= deadline) return form;
    if (!stillSettling(form)) {
      if (!signup || form?.pending || form?.challenge) return form;
      const confirmed = await confirmLanding(probe, Math.min(deadline, Date.now() + CONFIRM_MS));
      if (confirmed) return confirmed;
      form = await probe();
      continue;
    }
    await sleep(250);
    form = await probe();
  }
}

export function vaultSubmissionSucceeded(
  after: VaultForm | undefined,
  candidate?: Pick<VaultForm, "signup">,
): boolean {
  // A form gone with an error left in its place (a bounce to a code step that names a refusal) is
  // not a success: saving then would keep a password the site never took.
  if (!after || after.hasPassword || after.refused || after.challenge) return false;
  // Step 1 of a multi-step sign-up, or one still waiting on its email code or link: the account
  // is not made yet. Not saved, and kept for the step that finishes it.
  return !(candidate?.signup && (after.signupStep || after.pending));
}

/**
 * After the emailed link opened or the code went in: the site confirmed the account. A sign-in
 * form on the landing page is the site asking to log in with it, not a refusal.
 */
export function vaultVerifySucceeded(after: VaultForm | undefined): boolean {
  if (!after || after.refused || after.challenge) return false;
  return !after.pending || after.hasPassword;
}

/**
 * After the link opened: an unreadable landing page (Chrome's error page for a site's broken
 * redirect, as on Backloggd's HTTP 406) is not a refusal: the site took the link already.
 */
export function verifiedAfterLink(after: VaultForm | undefined): boolean {
  return after === undefined || vaultVerifySucceeded(after);
}

/**
 * What happened to a login the agent typed: `unsaved` when no external password manager took
 * it, so only Chrome's own "Save password?" prompt (browser UI agent code cannot click) can keep it.
 */
export type VaultOutcome = "saved" | "unsaved" | "skipped" | "failed" | "pending";

/** What the kernel asks the user when no password manager saved a login the agent made. */
export const SAVE_IN_CHROME =
  "Graft made a new login and keeps no passwords itself. Click Save in Chrome's password prompt (the key icon in the address bar reopens it), then Done.";
export const VAULT_PENDING =
  "the login is not saved yet: the site still waits on its email code or link; finish it with bu.fillCode or bu.openVerifyLink in this tab and it is saved then";
export const VAULT_SAVED = "the login (the password you typed) was saved; nothing to check";
export const UNSAVED_LOGIN_SAVED =
  "the user was asked to save the password you typed in Chrome's prompt and said done";
export const UNSAVED_LOGIN_NOTE =
  "the user did not confirm saving the password you typed in Chrome's prompt; tell them in your answer that the login may not be saved";

/** After a submit-like action: save the login unless the user's never-save list names the site. */
export async function finishVaultCapture(
  tabId: number,
  ask: VaultAsk,
): Promise<VaultOutcome | undefined> {
  await candidates.ready;
  const candidate = vaultCandidate(tabId);
  if (!candidate) return undefined;
  engineDebug("vault", "capture-start", { tab: tabId, source: candidate.source });
  const after = await formAfterSubmit(tabId, candidate.signup);
  engineDebug("vault", "form-after-submit", {
    tab: tabId,
    hasPassword: after?.hasPassword,
    refused: after?.refused,
    signupStep: after?.signupStep,
    challenge: after?.challenge,
    pending: after?.pending,
  });
  if (!vaultSubmissionSucceeded(after, candidate)) {
    // Only discard when the site explicitly refused the login; a non-submit click (e.g. checkbox),
    // a bot check or an unfinished sign-up step keeps it, so the real final step can still save.
    if (after?.refused) forgetVaultCandidate(tabId);
    else if (candidate.signup && after?.pending && !after.hasPassword && !after.challenge) {
      candidates.set(tabId, { ...candidate, awaitingVerify: true });
      return "pending";
    }
    return undefined;
  }
  return commitCandidate(tabId, candidate, ask);
}

/**
 * A sign-up held back for its email check: once bu.openVerifyLink or bu.fillCode finished it in
 * this tab and the page moved past the check, the login is saved.
 */
export async function finishVerifiedSignup(
  tabId: number,
  ask: VaultAsk,
): Promise<VaultOutcome | undefined> {
  await candidates.ready;
  const candidate = vaultCandidate(tabId);
  // A sign-up whose submit was read before the site moved on was never marked as waiting on its
  // email; the link or code going through for it is the same proof the account exists.
  if (!candidate?.awaitingVerify && !candidate?.signup) return undefined;
  const deadline = Date.now() + SUBMIT_SETTLE_MS * 2;
  let after = await probeVaultForm(tabId).catch(() => undefined);
  while (!vaultVerifySucceeded(after) && !after?.refused && Date.now() < deadline) {
    await sleep(250);
    after = await probeVaultForm(tabId).catch(() => undefined);
  }
  engineDebug("vault", "verify-after", { tab: tabId, pending: after?.pending });
  if (!verifiedAfterLink(after)) return "pending";
  return commitCandidate(tabId, candidate, ask);
}

async function commitCandidate(
  tabId: number,
  made: VaultCandidate,
  ask: VaultAsk,
): Promise<VaultOutcome> {
  const candidate = made;
  candidates.delete(tabId);
  if (await neverSave(candidate.site || new URL(candidate.url).hostname)) return "skipped";
  void ask;
  // No manager: a person who typed their own password sees Chrome's prompt themselves.
  return candidate.source === "agent" ? "unsaved" : "skipped";
}

onEngineInstall(() => {
  void chrome.storage.session.remove?.("graft-vault-candidates").catch(() => undefined);
  chrome.tabs.onRemoved.addListener((tabId) => {
    candidates.delete(tabId);
    identities.delete(tabId);
  });
});
