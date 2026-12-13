// A light sweep before an action: when a cookie banner, promo modal or onboarding tip covers the
// page, close or reject it first so the agent does not spend a model turn fighting an overlay.
// Only dismissive controls are used (reject, close, "not now", "skip"); an accept-only notice is
// reported, never clicked, and a purchase or destructive label is never a target. One sweep per
// page per few seconds, a hard cap on rounds, and every failure is silent: the action then runs
// exactly as it would have.
//
// Detection and choice are pure and unit-tested. The runtime below only reads geometry and text
// and clicks at the chosen control's own position, like a person.

export const SWEEPER_KEY = "graft-overlay-sweeper";

export type ObstructionKind = "cookie" | "modal" | "onboarding";

export interface SweepControl {
  label: string;
  x: number;
  y: number;
}

export type ControlIntent = "reject" | "close" | "accept" | "other";

const REJECT_WORDS =
  /^(reject|decline|deny|refuse|disagree|no,? thanks?|not now|only necessary|necessary only|use necessary|reject all|decline all|refuse all|opt out|don'?t (allow|accept)|disallow)\b/i;
const CLOSE_WORDS =
  /^(close|dismiss|skip|skip (tour|for now|onboarding)|maybe later|remind me later|later|not now|no thanks|got it|continue without|×|✕|✖)\b/i;
const ACCEPT_WORDS =
  /^(accept|allow|agree|ok(ay)?|got it|i understand|continue|start|subscribe|yes|enable)\b/i;
const DESTRUCTIVE_WORDS =
  /\b(buy|purchase|pay|order|checkout|subscribe|upgrade|delete|remove|unsubscribe|confirm|transfer|send|donate|book now|add to cart)\b/i;

/** What a button label asks for. Purchase and destructive labels are never a sweep target. */
export function controlIntent(label: unknown): ControlIntent {
  const text = String(label ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "other";
  if (DESTRUCTIVE_WORDS.test(text)) return "other";
  if (REJECT_WORDS.test(text)) return "reject";
  if (CLOSE_WORDS.test(text)) return "close";
  if (ACCEPT_WORDS.test(text)) return "accept";
  return "other";
}

/** The kind of overlay a dialog's wording marks it as. */
export function obstructionKind(text: string): ObstructionKind | undefined {
  const words = text.toLowerCase();
  if (
    /\b(cookies?|consent|gdpr|privacy|tracking|legitimate interest|data processing)\b/.test(words)
  )
    return "cookie";
  if (
    /\b(newsletter|promo|discount|offer|sale|subscribe|deal|coupon|win a|giveaway)\b|\d+% off\b|\bsave \d|limited time|first order|free shipping/.test(
      words,
    )
  )
    return "modal";
  if (
    /\b(onboarding|take a tour|walkthrough|getting started|next tip|tips? and tricks|tutorial)\b/.test(
      words,
    )
  )
    return "onboarding";
  return undefined;
}

export interface SweepChoice {
  control: SweepControl;
  intent: ControlIntent;
}

/**
 * The control to click: a reject beats a close (the safer privacy answer), and neither an accept
 * nor a purchase label is ever used. Undefined when the notice only offers to accept.
 */
export function chooseSweepControl(controls: readonly SweepControl[]): SweepChoice | undefined {
  const ranked = controls
    .map((control) => ({ control, intent: controlIntent(control.label) }))
    .filter((row) => row.intent === "reject" || row.intent === "close");
  const reject = ranked.find((row) => row.intent === "reject");
  if (reject) return reject;
  return ranked[0];
}

export interface SweepDecision {
  sweep: boolean;
  reason: string;
  choice?: SweepChoice;
}

/** Whether this overlay is worth a click now: on, not the page's own content, and closable. */
export function sweepDecision(input: {
  enabled: boolean;
  kind?: ObstructionKind;
  covering: boolean;
  controls: readonly SweepControl[];
  text?: string;
}): SweepDecision {
  if (!input.enabled) return { sweep: false, reason: "the overlay sweeper is off" };
  if (!input.kind) return { sweep: false, reason: "not a consent banner, promo or tour" };
  if (!input.covering)
    return { sweep: false, reason: "the overlay covers nothing the agent needs" };
  if (!input.text?.trim()) return { sweep: false, reason: "an empty overlay" };
  const choice = chooseSweepControl(input.controls);
  if (!choice)
    return {
      sweep: false,
      reason: "it only offers to accept; there is no reject or close to use",
    };
  return { sweep: true, reason: `${choice.intent} it`, choice };
}

/**
 * The page-side half: the covering overlay's kind, text and dismissive controls, with points.
 * "Covering" is deterministic: a large layer, a wide top bar, or any full-width bar — the bottom
 * cookie strip most sites ship is short, so area alone would miss it every time.
 */
export const SWEEP_SCAN = `(() => {
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const viewport = {w: innerWidth, h: innerHeight};
  const fixed = (el) => {
    const style = getComputedStyle(el);
    return style.position === 'fixed' || style.position === 'sticky';
  };
  const looks = /(cookie|consent|gdpr|privacy|banner|modal|dialog|popup|overlay|newsletter|promo|tour|onboarding|optin|lightbox)/i;
  const nodes = [...document.querySelectorAll('[role=dialog], [role=alertdialog], [aria-modal=true], [class*=cookie i], [id*=cookie i], [class*=consent i], [id*=consent i], [class*=gdpr i], [id*=gdpr i], [class*=newsletter i], [class*=promo i], [class*=onboard i], [class*=tour i], [class*=lightbox i], [class*=modal i]')];
  for (const node of nodes) {
    if (!shown(node) || !fixed(node)) continue;
    const box = node.getBoundingClientRect();
    const covering = box.width * box.height >= viewport.w * viewport.h * 0.15 || (box.width >= viewport.w * 0.6 && box.top < 160) || box.width >= viewport.w * 0.8;
    const text = clean(node.innerText || node.getAttribute('aria-label') || '').slice(0, 600);
    const named = looks.test(String(node.id || '') + ' ' + String(node.className || ''));
    if (!covering || (!text && !named)) continue;
    const controls = [...node.querySelectorAll('button, [role=button], a[href], input[type=submit]')]
      .filter(shown)
      .slice(0, 12)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {label: clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || ''), x: r.left + r.width / 2, y: r.top + r.height / 2};
      })
      .filter((control) => control.label && control.x >= 0 && control.y >= 0);
    return {kindText: text, named, covering, controls, top: box.top};
  }
  return null;
})()`;
