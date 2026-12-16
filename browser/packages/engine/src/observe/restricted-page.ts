// Pages and frames Chrome never lets an extension drive: its own chrome:// pages, failed-load
// error documents and another extension's pages or frames. Refusing an input there up front gives
// the agent a structured RESTRICTED_PAGE failure with a concrete next step instead of a raw CDP
// error.
import { BrowserActionError } from "../native-browser-common.js";
import { send } from "../cdp/send.js";

export type RestrictedPageKind = "chrome" | "error" | "extension" | "devtools" | "other";

export interface RestrictedPage {
  kind: RestrictedPageKind;
  url: string;
  /** Short human label: "chrome:// page", "error page", "another extension's frame". */
  what: string;
}

const CHROME_SCHEMES =
  /^(?:chrome|chrome-search|chrome-untrusted|edge|brave|opera|vivaldi|vivaldi-flow|vivaldi-histogram|vivaldi-internal|vivaldi-sync|vivaldi-site-settings|chrome-native|chrome-native-command|chrome-extension-unpacked):/i;
const ERROR_SCHEME = /^(?:chrome-error|chrome-net-error):/i;
const DEVTOOLS_SCHEME = /^devtools:/i;
const OTHER_RESTRICTED = /^(?:view-source|filesystem):/i;

/**
 * Whether an input action is refused on this URL, and why. Graft's own extension pages are
 * drivable like any tab; another extension's are not.
 */
export function restrictedPageOf(
  url: string | undefined,
  ownExtensionId?: string,
): RestrictedPage | undefined {
  const value = String(url ?? "").trim();
  if (!value) return undefined;
  if (ERROR_SCHEME.test(value)) return { kind: "error", url: value, what: "browser error page" };
  if (DEVTOOLS_SCHEME.test(value)) return { kind: "devtools", url: value, what: "DevTools page" };
  if (CHROME_SCHEMES.test(value)) return { kind: "chrome", url: value, what: "Chrome page" };
  if (/^chrome-extension:/i.test(value)) {
    let host = "";
    try {
      host = new URL(value).hostname;
    } catch {
      host = "";
    }
    if (ownExtensionId && host === ownExtensionId) return undefined;
    return { kind: "extension", url: value, what: "another extension's page" };
  }
  if (OTHER_RESTRICTED.test(value)) return { kind: "other", url: value, what: "restricted page" };
  return undefined;
}

/** The structured, actionable refusal for an input on a restricted page or frame. */
export function restrictedPageError(page: RestrictedPage): BrowserActionError {
  const hint =
    page.kind === "chrome" || page.kind === "devtools"
      ? "Chrome does not allow extensions to click or type on its own pages: ask the user to make that change, or navigate the tab to a normal web page."
      : page.kind === "error"
        ? "The document is Chrome's failed-load page, not the site: check the URL, reload or open the site in a new tab; do not keep clicking here."
        : page.kind === "extension"
          ? "Another extension's page or frame is not yours to drive: close that popup/menu or use the web page underneath, or ask the user to finish that step."
          : "This scheme is not driveable: navigate the tab to an http(s) web page, or ask the user to act here.";
  return new BrowserActionError(
    "RESTRICTED_PAGE",
    `RESTRICTED_PAGE (${page.what}: ${page.url.slice(0, 160)}): clicks, typing and drops are refused here. ${hint}`,
  );
}

/** Throws RESTRICTED_PAGE when the tab's URL cannot be driven. */
export function assertActionablePage(url: string | undefined, ownExtensionId?: string): void {
  const page = restrictedPageOf(url, ownExtensionId);
  if (page) throw restrictedPageError(page);
}

/** The URL of one frame id inside a Page.getFrameTree result. */
export function frameUrlOf(
  tree: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } | undefined,
  frameId: string,
): string | undefined {
  const found = findFrame(tree, frameId);
  return found?.url;
}

function findFrame(
  tree: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } | undefined,
  frameId: string,
): { id?: string; url?: string } | undefined {
  if (!tree || !tree.frame) return undefined;
  if (tree.frame.id === frameId) return tree.frame;
  for (const child of (tree.childFrames as typeof tree.childFrames) ?? []) {
    const hit = findFrame(child as typeof tree, frameId);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Refuses a target inside a restricted frame (another extension's frame, chrome:// frame, error
 * frame). Frame URLs are read from the page's own frame tree; a lookup failure never blocks.
 */
export async function assertActionableFrame(
  debuggee: chrome.debugger.Debuggee,
  frameId: string | undefined,
): Promise<void> {
  if (!frameId) return;
  const tree = (await send(debuggee, "Page.getFrameTree", undefined, {
    label: "restrictedFrame",
  }).catch(() => undefined)) as
    | { frameTree?: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } }
    | { frame?: { id?: string; url?: string }; childFrames?: unknown[] }
    | undefined;
  const root = tree && "frameTree" in tree ? tree.frameTree : (tree as { frame?: unknown });
  const url = frameUrlOf(
    root as { frame?: { id?: string; url?: string }; childFrames?: unknown[] },
    frameId,
  );
  if (!url) return;
  const own = typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime.id : undefined;
  const page = restrictedPageOf(url, own);
  if (page) throw restrictedPageError(page);
}
