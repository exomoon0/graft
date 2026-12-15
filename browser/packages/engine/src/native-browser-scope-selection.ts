// page.selectFreeScopes(): tick every free OAuth/API permission checkbox on the page and leave
// the rest alone. A scope is skipped when it is disabled or aria-disabled, locked, or paid —
// a price marker, a paid/pro/premium/enterprise label, or a paywall ancestor. The classifier
// below is the tested rule; the page-side script (SCOPE_SELECT_SCRIPT) carries the same rule
// inline because it runs in the page, and the linkedom fixture test runs that very script.
import { evalIsolated } from "./cdp/isolated-world.js";
import { withBrowserDebugger } from "./native-browser-session.js";

export interface ScopeControlDesc {
  label: string;
  disabled?: boolean;
  ariaDisabled?: boolean;
  locked?: boolean;
  /** Text near the control that might carry a price (a price span, a plan note). */
  priceText?: string;
  checked?: boolean;
}

export type ScopeClass = "free" | "paid" | "disabled";

const PAID_LABEL =
  /\b(paid|premium|pro|enterprise|business|ultimate|advanced|upgrade|required plan|subscription)\b/i;
const PRICE_MARKER =
  /([$€£¥]\s?\d|usd\s?\d|\d\s?(usd|eur|gbp)|\/\s*(mo|month|yr|year)\b|per (month|seat|user))/i;
const LOCKED_LABEL = /(locked|🔒|\block\b)/i;

/** The deterministic scope rule: disabled/locked first, then paid markers, else free. */
export function classifyScope(desc: ScopeControlDesc): ScopeClass {
  if (desc.disabled || desc.ariaDisabled || desc.locked) return "disabled";
  if (LOCKED_LABEL.test(desc.label)) return "disabled";
  if (PAID_LABEL.test(desc.label) || PAID_LABEL.test(desc.priceText ?? "")) return "paid";
  if (PRICE_MARKER.test(desc.label) || PRICE_MARKER.test(desc.priceText ?? "")) return "paid";
  return "free";
}

export interface ScopeSelectionResult {
  selected: string[];
  skippedPaid: string[];
  skippedDisabled: string[];
}

/**
 * The page-side selector, self-contained (it runs in the inspected page). For every checkbox
 * (native or role=checkbox) it reads the label from its <label>, aria-label or wrapping row,
 * classifies it with the same rule as classifyScope, and clicks the free unchecked ones.
 */
export const SCOPE_SELECT_SCRIPT = `(() => {
  const PAID = /\\b(paid|premium|pro|enterprise|business|ultimate|advanced|upgrade|required plan|subscription)\\b/i;
  const PRICE = /([$€£¥]\\s?\\d|usd\\s?\\d|\\d\\s?(usd|eur|gbp)|\\/\\s*(mo|month|yr|year)\\b|per (month|seat|user))/i;
  const LOCKED = /(locked|🔒|\\block\\b)/i;
  const textOf = (el) => (el ? (el.innerText || el.textContent || "") : "").replace(/\\s+/g, " ").trim();
  const labelOf = (el) => {
    const labelledBy = el.getAttribute && el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf);
      if (parts.join(" ")) return parts.join(" ");
    }
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria;
    const label = el.closest("label");
    if (label) return textOf(label);
    let node = el.parentElement;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const near = textOf(node);
      if (near && near.length <= 160) return near;
    }
    return el.name || el.value || "";
  };
  const priceOf = (el) => {
    // Only the control's own row counts: ascending to a page container would borrow another
    // scope's price. The row is the parent, plus the grandparent when the parent is an inline
    // wrapper (a span around the box inside its label or list item).
    const chain = [];
    if (el.parentElement) chain.push(el.parentElement);
    if (el.parentElement && el.parentElement.tagName === "SPAN" && el.parentElement.parentElement)
      chain.push(el.parentElement.parentElement);
    for (const node of chain) {
      const text = textOf(node);
      if (text.length <= 160 && PRICE.test(text)) return text;
    }
    return "";
  };
  const isDisabled = (el) => {
    if (el.disabled || (el.hasAttribute && el.hasAttribute("disabled"))) return true;
    if ((el.getAttribute && el.getAttribute("aria-disabled")) === "true") return true;
    const fieldset = el.closest("fieldset");
    if (fieldset && (fieldset.disabled || fieldset.hasAttribute("disabled"))) return true;
    return false;
  };
  const isPaidAncestor = (el) => Boolean(el.closest("[data-paid='true'], .paid, .premium-scope, [data-plan='paid']"));
  const result = {selected: [], skippedPaid: [], skippedDisabled: []};
  const boxes = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')];
  for (const el of boxes) {
    const label = labelOf(el).slice(0, 80) || "(scope)";
    const priceText = priceOf(el);
    const locked = LOCKED.test(label) || Boolean(el.closest("[aria-locked='true'], [data-locked='true']"));
    if (isDisabled(el) || locked) { result.skippedDisabled.push(label); continue; }
    if (PAID.test(label) || PAID.test(priceText) || isPaidAncestor(el)) { result.skippedPaid.push(label); continue; }
    const checked = el.type === "checkbox" ? el.checked : el.getAttribute("aria-checked") === "true";
    if (!checked) { el.click(); result.selected.push(label); }
  }
  return result;
})()`;

interface CdpValue {
  result?: { value?: ScopeSelectionResult };
}

/** Runs the selector in the tab and returns what it ticked and skipped (labels only, no values). */
export async function selectFreeScopesOnPage(tabId: number): Promise<ScopeSelectionResult> {
  const value = await withBrowserDebugger(tabId, (debuggee) =>
    evalIsolated<CdpValue>(
      debuggee,
      { expression: SCOPE_SELECT_SCRIPT, returnByValue: true, silent: true },
      { label: "selectFreeScopes", ms: 5_000 },
    ),
  ).catch(() => undefined);
  const found = value?.result?.value;
  return {
    selected: Array.isArray(found?.selected) ? found.selected.map(String) : [],
    skippedPaid: Array.isArray(found?.skippedPaid) ? found.skippedPaid.map(String) : [],
    skippedDisabled: Array.isArray(found?.skippedDisabled) ? found.skippedDisabled.map(String) : [],
  };
}
