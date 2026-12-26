// The human-only gates: a passkey/WebAuthn prompt, a code that only reaches the user's phone, a
// captcha, or the final payment/transfer confirmation. These are the moments an agent must stop.
// This module recognises them from page signals, builds the structured hand-off payload the
// desktop and the chat card show (what it is, what to do, where), and decides when the gate has
// actually cleared so the flow can resume by itself instead of waiting for a Done click.
//
// The classifier, the notification shape and the "cleared" rule are pure and unit-tested; the
// page probe and the polling live in native-browser-handoff-gates-runtime.ts.

export type HumanGateKind = "passkey" | "sms-otp" | "captcha" | "payment-confirmation";

export interface GateSignals {
  url?: string;
  title?: string;
  text?: string;
  /** navigator.credentials is available and the page is asking for a credential. */
  hasWebAuthn?: boolean;
  hasPasskeyButton?: boolean;
  hasOneTimeCode?: boolean;
  hasCaptcha?: boolean;
  /** A card/UPI/transfer form with its final confirm or pay button visible. */
  hasPaymentReview?: boolean;
}

export interface HumanGate {
  kind: HumanGateKind;
  /** One line in plain English for the user. */
  guidance: string;
  /** What the agent does next in the tab once the user clears it. */
  resume: string;
  /** Whether the gate disappearing is enough to continue. */
  autoResume: boolean;
}

const PASSKEY_WORDS =
  /\b(passkey|passkeys|webauthn|security key|touch id|face id|windows hello|fingerprint|use your device|approve with your (phone|device|passkey)|sign in with your device|platform authenticator)\b/i;
const SMS_WORDS =
  /\b(text message|sms|code (we|has been) sent|sent (you )?a (code|text)|enter the code from|verify your phone|one-time password|check your phone for)\b/i;
const CAPTCHA_WORDS =
  /\b(captcha|verify you are human|i'?m not a robot|are you a robot|press and hold|complete the security check|select all images|solve this puzzle)\b/i;
const PAYMENT_WORDS =
  /\b(confirm (and )?pay|confirm payment|pay now|place order|authori[sz]e payment|confirm (this )?transfer|transfer now|complete (your )?purchase|confirm (your )?booking)\b/i;

/** One human-only gate, or undefined when the page asks for nothing a person alone can do. */
export function classifyHumanGate(signals: GateSignals): HumanGate | undefined {
  const text = `${signals.title ?? ""}\n${signals.text ?? ""}`;
  if (signals.hasWebAuthn === true || signals.hasPasskeyButton === true)
    return {
      kind: "passkey",
      guidance: "Approve the sign-in with your passkey, Touch ID or security key in the tab.",
      resume: "continue the flow once the passkey prompt is answered",
      autoResume: true,
    };
  if (signals.hasCaptcha === true || CAPTCHA_WORDS.test(text))
    return {
      kind: "captcha",
      guidance: "Finish the human check in the tab.",
      resume: "continue once the page has let the flow through",
      autoResume: true,
    };
  if (signals.hasOneTimeCode === true && SMS_WORDS.test(text))
    return {
      kind: "sms-otp",
      guidance: "Type the code from your phone in the tab.",
      resume: "continue once the code is entered",
      autoResume: true,
    };
  if (signals.hasPaymentReview === true)
    return {
      kind: "payment-confirmation",
      guidance: "Confirm the payment or transfer in the tab.",
      resume: "continue once the payment step finishes",
      autoResume: true,
    };
  return undefined;
}

export interface GateTarget {
  /** Where the user's attention should land, in page coordinates. */
  x?: number;
  y?: number;
  selector?: string;
}

export interface GateNotification {
  title: string;
  message: string;
  contextMessage?: string;
  priority: number;
  buttons: { title: string }[];
  /** A structured payload a desktop notification hook or the chat card can render. */
  event: {
    kind: "handoff";
    gate: HumanGateKind;
    site?: string;
    message: string;
    guidance: string;
    resume: string;
    autoResume: boolean;
    target?: GateTarget;
    at: string;
  };
}

const TITLES: Record<HumanGateKind, string> = {
  passkey: "Approve the passkey",
  "sms-otp": "A code is on your phone",
  captcha: "Finish the check",
  "payment-confirmation": "Confirm the payment",
};

/** The notification and structured event for a gate: one shape for every desktop surface. */
export function gateNotification(
  gate: HumanGate,
  input: { message: string; site?: string; target?: GateTarget; now?: string },
): GateNotification {
  const message = input.message.trim() || gate.guidance;
  return {
    title: TITLES[gate.kind],
    message: `${gate.guidance} Then Graft continues on its own.`,
    ...(input.site ? { contextMessage: input.site } : {}),
    priority: 2,
    buttons: [{ title: "Focus tab" }],
    event: {
      kind: "handoff",
      gate: gate.kind,
      ...(input.site ? { site: input.site } : {}),
      message,
      guidance: gate.guidance,
      resume: gate.resume,
      autoResume: gate.autoResume,
      ...(input.target ? { target: input.target } : {}),
      at: input.now ?? new Date().toISOString(),
    },
  };
}

const GATE_WORDS: Record<HumanGateKind, RegExp> = {
  passkey: PASSKEY_WORDS,
  "sms-otp": /\b(enter the code|one-time password|verify your phone|code from your phone)\b/i,
  captcha: CAPTCHA_WORDS,
  "payment-confirmation": PAYMENT_WORDS,
};

/**
 * Whether the gate is gone: a new URL always counts; otherwise the gate's own markup and wording
 * both have to be gone (a page that keeps a passkey button around has not moved on).
 */
function urlWithoutHash(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return raw.split("#")[0] ?? raw;
  }
}

export function gateCleared(
  gate: HumanGate,
  before: GateSignals,
  after: GateSignals | undefined,
): boolean {
  if (!after) return false;
  // A fragment-only change is not a new page and must never clear a human gate.
  if (before.url && after.url && urlWithoutHash(before.url) !== urlWithoutHash(after.url))
    return true;
  const text = `${after.title ?? ""}\n${after.text ?? ""}`;
  const wording = GATE_WORDS[gate.kind].test(text);
  const markup = signalFor(gate.kind, after);
  return !wording && !markup;
}

function signalFor(kind: HumanGateKind, signals: GateSignals): boolean {
  if (kind === "passkey") return signals.hasWebAuthn === true || signals.hasPasskeyButton === true;
  if (kind === "sms-otp") return signals.hasOneTimeCode === true;
  if (kind === "captcha") return signals.hasCaptcha === true;
  return signals.hasPaymentReview === true;
}

/** The page half: the gate's wording and the markup behind it, read once per poll. */
export const GATE_SNAPSHOT = `(() => {
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const text = clean(document.body ? document.body.innerText : '').slice(0, 4000);
  const buttons = [...document.querySelectorAll('button, [role=button], input[type=submit]')].filter(shown);
  const labels = buttons.map((el) => clean(el.innerText || el.value || el.getAttribute('aria-label') || ''));
  const inputs = [...document.querySelectorAll('input, select, textarea')].filter(shown);
  const captcha = [...document.querySelectorAll('iframe')].some((el) => /captcha|turnstile|hcaptcha|recaptcha|arkoselabs|funcaptcha/i.test(String(el.getAttribute('src') || '')));
  return {
    url: location.href,
    title: document.title,
    text,
    hasWebAuthn: typeof navigator.credentials !== 'undefined' && /passkey|webauthn|security key|touch id|face id|windows hello|fingerprint/i.test(text),
    hasPasskeyButton: labels.some((label) => /passkey|security key|touch id|face id|windows hello|fingerprint/i.test(label)),
    hasOneTimeCode: inputs.some((el) => /one-time-code/i.test(el.getAttribute('autocomplete') || '') || (/otp|2fa|mfa|passcode|verification code/i.test((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '')))),
    hasCaptcha: captcha || /captcha|verify you are human|i'?m not a robot|press and hold|select all images/i.test(text),
    hasPaymentReview: inputs.some((el) => /card|cc-|credit|upi|iban|account.?number/i.test((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('autocomplete') || ''))) && labels.some((label) => /confirm (and )?pay|pay now|place order|authori[sz]e payment|confirm (this )?transfer|transfer now|complete (your )?purchase/i.test(label)),
  };
})()`;
