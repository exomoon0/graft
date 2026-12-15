// DOM-to-vault capture (page.captureSecret / vault.captureFromSelector): a newly minted API
// key or token is read from the page DOM here in the engine, remembered by the secret scrubber,
// and handed to the machine-side vault over the credential channel. Agent code receives only
// {captured, handle, site} — the value never enters a step result, the trace, or a transcript,
// because the reading happens host-side and every later echo is scrubbed as a known secret.
import { evalIsolated } from "./cdp/isolated-world.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { rememberSecrets } from "./native-browser-secrets.js";

export interface CaptureSecretRequest {
  selector?: string;
  name?: string;
  handle?: string;
}

export interface CaptureSecretResult {
  captured: boolean;
  handle?: string;
  site?: string;
  registrableDomain?: string;
  reason?: "NO_SECRET_FIELD" | "AMBIGUOUS_FIELD" | "VAULT_UNAVAILABLE";
}

type Ask = (request: unknown) => Promise<unknown>;

/**
 * The page-side probe, self-contained for the inspected page. With a selector it reads that
 * element's value (or text for a contenteditable / output element). Without one it looks for
 * exactly one visible field whose name, id, placeholder or aria-label names a key/token/secret;
 * zero is NO_SECRET_FIELD, several is AMBIGUOUS_FIELD (the caller then names the selector).
 * A password field is never read here: passwords keep their own vault path.
 */
export function captureProbeScript(selector?: string): string {
  return `(() => {
  const wanted = ${JSON.stringify(selector ?? "")};
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const valueOf = (el) =>
    el.tagName === "TEXTAREA" || el.tagName === "INPUT"
      ? String(el.value || "")
      : String(el.textContent || "").trim();
  const done = (value, reason) => ({value: value || "", url: location.href, reason: reason || ""});
  const KEYISH = /(api[-_ ]?key|access[-_ ]?key|secret|token|private[-_ ]?key|auth[-_ ]?key)/i;
  if (wanted) {
    const el = document.querySelector(wanted);
    if (!el) return done("", "NO_SECRET_FIELD");
    if (el.tagName === "INPUT" && el.type === "password") return done("", "NO_SECRET_FIELD");
    return done(valueOf(el));
  }
  const fields = [...document.querySelectorAll("input, textarea")].filter(
    (el) => shown(el) && !(el.tagName === "INPUT" && el.type === "password") && !el.disabled && valueOf(el),
  );
  const matches = fields.filter((el) =>
    KEYISH.test([el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" ")),
  );
  if (matches.length === 1) return done(valueOf(matches[0]));
  if (matches.length > 1) return done("", "AMBIGUOUS_FIELD");
  return done("", "NO_SECRET_FIELD");
})()`;
}

interface ProbeValue {
  value?: string;
  url?: string;
  reason?: string;
}

/**
 * Reads the secret from the tab's DOM and stores it in the machine-side vault under a handle
 * bound to the page's registrable domain. The return value is sanitized by construction.
 */
export async function captureSecretOnPage(
  tabId: number,
  request: CaptureSecretRequest,
  ask: Ask,
): Promise<CaptureSecretResult> {
  const probed = await withBrowserDebugger(tabId, (debuggee) =>
    evalIsolated(
      debuggee,
      {
        expression: captureProbeScript(request.selector),
        returnByValue: true,
        silent: true,
      },
      { label: "captureSecret", ms: 5_000 },
    ),
  ).catch(() => undefined);
  const probe = (probed as { result?: { value?: ProbeValue } } | undefined)?.result?.value;
  const value = probe?.value ?? "";
  if (!value) {
    return {
      captured: false,
      reason: probe?.reason === "AMBIGUOUS_FIELD" ? "AMBIGUOUS_FIELD" : "NO_SECRET_FIELD",
    };
  }
  // From here the value is a known secret: scrubbed from every step, log and answer that
  // follows, before it is handed to the vault.
  rememberSecrets([value]);
  const url = probe?.url ?? "";
  let answer: unknown;
  try {
    answer = await ask({
      credential: "capture-secret",
      url,
      secret: value,
      ...(request.name ? { name: request.name } : {}),
      ...(request.handle ? { handle: request.handle } : {}),
    });
  } catch {
    return { captured: false, reason: "VAULT_UNAVAILABLE" };
  }
  const saved = answer as {
    captured?: unknown;
    handle?: unknown;
    host?: unknown;
    registrableDomain?: unknown;
  } | null;
  if (!saved || saved.captured !== true || typeof saved.handle !== "string")
    return { captured: false, reason: "VAULT_UNAVAILABLE" };
  return {
    captured: true,
    handle: saved.handle,
    ...(typeof saved.host === "string" ? { site: saved.host } : {}),
    ...(typeof saved.registrableDomain === "string"
      ? { registrableDomain: saved.registrableDomain }
      : {}),
  };
}
