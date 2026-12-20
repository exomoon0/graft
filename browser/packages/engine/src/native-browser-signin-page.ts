import { send } from "./cdp/send.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { suppressChromeNativeAutofill } from "./native-browser-autofill-runtime.js";
import { AUTOFILL_SUPPRESSED_ATTR } from "./native-browser-autofill.js";
import { DEEP, MARK, evaluate, evaluateForm, scanDeep } from "./native-browser-signin-find.js";

export { evaluate };

// The page side of a password-manager sign-in: find the sign-in fields, type into them as real
// keystrokes (sites that ignore scripted values still see them), and press the form's button.

export interface SignInFields {
  user: boolean;
  userValue: string;
  password: boolean;
  code: boolean;
  submit: boolean;
  captcha: boolean;
  /** A challenge widget on the page, named (empty when none): why a submit may have done nothing. */
  challenge?: string;
  url: string;
  /** One-character boxes the one-time code is split across (0 when it is one field). */
  codeBoxes?: number;
  /** The host the form posts to, when it is another site than the page. */
  foreign?: string;
  /** The page asks the user to approve the sign-in on another device. */
  approve?: boolean;
  /** Something covers the sign-in field (a cookie or promo banner). */
  covered?: boolean;
  /** The password field holds a value (only whether, never the value). */
  passwordFilled?: boolean;
  /** Chrome shows (or filled) one of its saved logins in the username or password field. */
  autofill?: boolean;
}

/**
 * Word-boundary OTP detection: tokenise on separators and camelCase, so "barcode", "decode" or
 * a login field whose name merely contains the letters never reads as a code field. Runs in the
 * page (injected into SCAN) and is unit-tested here on the same function.
 */
export function isCodeFieldText(wordsText: string, nameIdText: string): boolean {
  const toks = (s: string) =>
    String(s || "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const t = toks(wordsText);
  const idt = toks(nameIdText);
  const explicitOtp = t.some((w) => ["otp", "totp", "2fa", "mfa", "passcode"].includes(w));
  // Sites name email-code fields `email_otp` / `sudo_email_otp` and mask them with placeholders
  // such as `XXXXXXXX` (or X X X X X X X X). Both identify a code field even when the name also
  // carries an identity word like "email", which otherwise keeps a username field out.
  const maskPlaceholder =
    /(?:^|[^A-Za-z0-9])(?:[Xx•·*]{4,})(?=$|[^A-Za-z0-9])/.test(String(wordsText || "")) ||
    /(?:^|\s)[Xx](?:\s+[Xx]){3,}(?=\s|$)/.test(String(wordsText || ""));
  const genericCode = t.some((w) => ["code", "verify", "verification"].includes(w));
  if (!explicitOtp && !maskPlaceholder && !genericCode) return false;
  if (explicitOtp || maskPlaceholder) return true;
  return !idt.some((w) => ["user", "username", "email", "login", "phone", "mobile"].includes(w));
}

/** Marks the visible username, password, one-time-code field and submit button. */
const SCAN = `(() => {
  const mark = ${JSON.stringify(MARK)};
  ${DEEP}
  all("[" + mark + "]").forEach((el) => el.removeAttribute(mark));
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = (el.ownerDocument.defaultView || window).getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && !el.disabled && !el.readOnly;
  };
  const words = (el) => [el.name, el.id, el.placeholder, el.getAttribute("aria-label"), el.autocomplete].join(" ");
  const isCodeFieldText = ${isCodeFieldText.toString()};
  const codeTok = (el) => isCodeFieldText(words(el), el.name + " " + el.id);
  const inputs = all("input").filter(shown);
  const password = inputs.find((el) => el.type === "password" && !/new-password/.test(el.autocomplete));
  let code = inputs.find((el) => el !== password && !el.hasAttribute("${AUTOFILL_SUPPRESSED_ATTR}") && ["text", "tel", "number", ""].includes(el.type) &&
    (/one-time-code/.test(el.autocomplete) || codeTok(el)));
  const single = (el) => ["text", "tel", "number", ""].includes(el.type) && Number(el.maxLength) === 1;
  const boxes = inputs.filter(single);
  const codeBoxes = boxes.length >= 4 && boxes.length <= 8 && boxes.every((el) => el.closest("form") === boxes[0].closest("form")) ? boxes : [];
  if (codeBoxes.length) code = undefined;
  const user = inputs.find((el) => el !== password && el !== code && !codeBoxes.includes(el) && ["text", "email", "tel", ""].includes(el.type) &&
    (el.hasAttribute("${AUTOFILL_SUPPRESSED_ATTR}") || /username|email/.test(el.autocomplete) || el.type === "email" || /user|email|login|account|identifier|phone|mobile/i.test(words(el))));
  const field = password || code || codeBoxes[0] || user;
  const site = (host) => { const parts = host.replace(/^www[.]/, "").split("."); const n = parts.length >= 3 && parts[parts.length - 1].length === 2 && /^(co|com|org|net|ac|gov|edu)$/.test(parts[parts.length - 2]) ? 3 : 2; return parts.slice(-n).join("."); };
  let foreign = "";
  const where = field ? (field.ownerDocument.defaultView || window).location : location;
  if (field && (password || user) && site(where.hostname) !== site(location.hostname)) foreign = where.hostname;
  if (field && field.form && (password || user)) {
    try {
      const action = new URL(field.form.getAttribute("action") || where.href, where.href);
      if (/^https?:$/.test(action.protocol) && site(action.hostname) !== site(where.hostname)) foreign = action.hostname;
    } catch {}
  }
  let covered = false;
  if (field) {
    const box = field.getBoundingClientRect();
    const root = field.getRootNode();
    const top = (root.elementFromPoint ? root : field.ownerDocument).elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    covered = Boolean(top && top !== field && !field.contains(top) && !top.contains(field) && !(top.tagName === "LABEL"));
  }
  const text = roots(document).map((root) => (root.body || root.host || root).innerText || "").join("\\n").slice(0, 5000);
  const approve = !field && /(approve|confirm|tap|allow)[^.]{0,60}(sign.?in|log.?in|request|notification)[^.]{0,60}(phone|device|app)|check your (phone|device|authenticator app)|sent a (push|notification)/i.test(text);
  const scope = field ? field.form || field.getRootNode() : document;
  const buttons = [...scope.querySelectorAll("button, input[type=submit], [role=button]")].filter(shown);
  const label = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || "").trim();
  const SUBMIT_WORDS = /^(sign ?in|log ?in|continue|next|submit|verify|sign on|proceed)$/i;
  // AniList's "Login" is a plain <div class="submit">: no button role, so Enter on the password
  // did nothing and its already-passed Turnstile took the blame as "CAPTCHA".
  const styled = () => [...scope.querySelectorAll("div, span, a")].filter(shown).find((el) =>
    /submit|login|log-in|sign-?in|btn|button/i.test(String(el.className || "")) && SUBMIT_WORDS.test(label(el)));
  const submit = buttons.find((el) => field && field.form && el.type === "submit") ||
    buttons.find((el) => SUBMIT_WORDS.test(label(el))) || (field ? styled() : undefined);
  for (const [name, el] of [["user", user], ["password", password], ["code", code], ["submit", submit]])
    if (el) el.setAttribute(mark, name);
  codeBoxes.forEach((el, index) => el.setAttribute(mark, "code-" + index));
  // An invisible reCAPTCHA (only its corner badge shows: MyAnimeList) runs on submit by itself,
  // so it holds nothing back; only a widget the user would see and answer counts.
  const captcha = all('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], iframe[src*="arkoselabs"]')
    .some((el) => !/[?&]size=invisible\b/.test(el.src) && shown(el));
  // Any challenge widget, even one that stays quiet until the form is sent: only used to explain
  // a submit that had no effect, never to stop before trying.
  const challenge = one('iframe[src*="recaptcha"][src*="bframe"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]') ? "a puzzle (image, slider or audio)"
    : /just a moment|attention required|checking your browser/i.test(document.title) || (one('iframe[src*="challenges.cloudflare"], [name="cf-turnstile-response"], .cf-turnstile') && !all('[name="cf-turnstile-response"]').some((el) => el.value)) ? "a Cloudflare Turnstile one-touch check"
    : one('iframe[src*="hcaptcha"], [name="h-captcha-response"], .h-captcha') ? "an hCaptcha check"
    : one('[name="g-recaptcha-response"], .g-recaptcha, iframe[src*="recaptcha"]') ? "a reCAPTCHA checkbox" : "";
  return { user: Boolean(user), userValue: user ? user.value : "", password: Boolean(password),
    code: Boolean(code) || codeBoxes.length > 0, submit: Boolean(submit), captcha, challenge, url: location.href,
    codeBoxes: codeBoxes.length, foreign, approve, covered, passwordFilled: Boolean(password && password.value),
    autofill: [user, password].some((el) => { try { return Boolean(el && el.matches(":-webkit-autofill")); } catch { return false; } }) };
})()`;

const FOCUS = (name: string) => `(() => {
  ${DEEP}
  const el = one('[${MARK}="${name}"]');
  if (!el) return false;
  // A field inside a same-origin frame takes focus once its frame has it.
  for (let win = el.ownerDocument.defaultView; win && win !== window && win.frameElement; win = win.parent) win.frameElement.focus();
  el.focus();
  el.select && el.select();
  let active = el.ownerDocument.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  return active === el;
})()`;

// A disabled button swallows a click without a sound (npm keeps Sign In disabled until its own
// state catches up with the fields), so it reports "disabled" and the submit waits, then uses Enter.
const CLICK = `(() => {
  ${DEEP}
  const el = one('[${MARK}="submit"]');
  if (!el) return false;
  if (el.disabled || el.getAttribute("aria-disabled") === "true") return "disabled";
  el.click();
  return true;
})()`;

const CLEAR_PASSWORD = `(() => {
  ${DEEP}
  for (const el of all('input[type=password]')) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
})()`;

/**
 * Clears a banner covering the sign-in form: the most private choice first (reject, necessary
 * only), then a close or accept button inside a fixed, on-top layer.
 */
const CLEAR_COVER = `(() => {
  const fixed = (el) => { for (let node = el; node && node !== document.body; node = node.parentElement) { const position = getComputedStyle(node).position; if (position === "fixed" || position === "sticky") return true; } return false; };
  const label = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || "").trim();
  const buttons = [...document.querySelectorAll("button, [role=button], a, input[type=button], input[type=submit]")]
    .filter((el) => fixed(el) && el.getBoundingClientRect().width > 0 && !el.closest("form [${MARK}]"));
  for (const pattern of [/^(reject|decline|refuse)( all)?$|necessary only|only (necessary|essential)|essential only/i, /^(close|dismiss|no,? thanks|not now|maybe later|×|x)$/i, /^(accept|agree|got it|ok|i understand|allow)( all)?$/i]) {
    const button = buttons.find((el) => pattern.test(label(el)));
    if (button) { button.click(); return true; }
  }
  return false;
})()`;

export async function clearCover(tabId: number): Promise<boolean> {
  return Boolean(await evaluate(tabId, CLEAR_COVER).catch(() => false));
}

/** Types a one-time code one character per box, for codes split across separate boxes. */
export async function typeCodeBoxes(tabId: number, code: string, boxes: number): Promise<boolean> {
  const characters = [...code];
  if (characters.length !== boxes) return typeInto(tabId, "code-0", code);
  for (const [index, character] of characters.entries())
    if (!(await typeInto(tabId, `code-${index}`, character))) return false;
  return true;
}

export async function scanFields(tabId: number): Promise<SignInFields | undefined> {
  const value = await scanDeep<SignInFields>(tabId, SCAN);
  return value && typeof value === "object" ? value : undefined;
}

/** Selects the marked field and types the value into it with the keyboard. */
export async function typeInto(tabId: number, field: string, value: string): Promise<boolean> {
  // Login fields only: suppress Chrome's native dropdown before focusing, when the user opted
  // in to password-manager autofill (the helper itself checks the setting).
  if (field === "user" || field === "password")
    await suppressChromeNativeAutofill(tabId).catch(() => false);
  if (!(await evaluateForm(tabId, FOCUS(field)).catch(() => false))) return false;
  await withBrowserDebugger(tabId, async (debuggee) => {
    await send(
      debuggee,
      "Input.dispatchKeyEvent",
      {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      },
      { label: "typeInto" },
    );
    await send(
      debuggee,
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      },
      { label: "typeInto" },
    );
    await send(debuggee, "Input.insertText", { text: value }, { label: "typeInto" });
  });
  return true;
}

/** Presses the form's button, or Enter in the field when there is none. */
export async function submitForm(tabId: number): Promise<void> {
  if (await clickSubmit(tabId)) return;
  // Enter goes to the field that has focus: the password, when there is one.
  await evaluateForm(tabId, FOCUS("password")).catch(() => false);
  await withBrowserDebugger(tabId, async (debuggee) => {
    for (const type of ["keyDown", "keyUp"] as const)
      await send(
        debuggee,
        "Input.dispatchKeyEvent",
        {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          ...(type === "keyDown" ? { text: "\r" } : {}),
        },
        { label: "submitForm" },
      );
  });
}

/** Clicks the form's button, waiting up to 2 s for a disabled one to turn on. */
export async function clickSubmit(
  tabId: number,
  evaluate: (tabId: number, code: string) => Promise<unknown> = evaluateForm,
  waitMs = 2000,
): Promise<boolean> {
  for (const until = Date.now() + waitMs; ;) {
    const clicked = await evaluate(tabId, CLICK).catch(() => false);
    if (clicked !== "disabled") return clicked === true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const CENTER = (name: string) => `(() => {
  ${DEEP}
  const el = one('[${MARK}="${name}"]');
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "nearest" });
  const box = el.getBoundingClientRect();
  let x = box.left + Math.min(box.width / 2, 40), y = box.top + box.height / 2;
  // A field in a same-origin frame: add each frame's place in its parent.
  for (let win = el.ownerDocument.defaultView; win && win !== window && win.frameElement; win = win.parent) {
    const frame = win.frameElement.getBoundingClientRect();
    x += frame.left + win.frameElement.clientLeft; y += frame.top + win.frameElement.clientTop;
  }
  return { x, y };
})()`;

/** Where to click in the marked field, in viewport pixels, after scrolling it into view. */
export async function fieldPoint(
  tabId: number,
  field: string,
): Promise<{ x: number; y: number } | undefined> {
  const point = (await evaluateForm(tabId, CENTER(field)).catch(() => undefined)) as
    { x?: unknown; y?: unknown } | null | undefined;
  return typeof point?.x === "number" && typeof point.y === "number"
    ? { x: point.x, y: point.y }
    : undefined;
}

export function clearPasswords(tabId: number): Promise<void> {
  return evaluateForm(tabId, CLEAR_PASSWORD).then(
    () => undefined,
    () => undefined,
  );
}

/** Waits for the page to move on after a submit: new fields, a new address, or nothing left. */
export async function waitForChange(
  tabId: number,
  before: SignInFields,
  timeoutMs = 12_000,
): Promise<SignInFields | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: SignInFields | undefined;
  await new Promise((resolve) => setTimeout(resolve, 800));
  while (Date.now() < deadline) {
    last = await scanFields(tabId);
    if (last && changed(before, last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return last;
}

function changed(before: SignInFields, after: SignInFields): boolean {
  return (
    after.url !== before.url ||
    after.password !== before.password ||
    after.code !== before.code ||
    after.captcha !== before.captcha ||
    Boolean(after.approve) !== Boolean(before.approve)
  );
}
