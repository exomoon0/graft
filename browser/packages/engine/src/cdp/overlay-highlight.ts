// DevTools Overlay highlight for an action target: Chrome's own `Overlay.highlightRect`
// draws the box (a 1.3 s flash here), so no DOM node of ours lands in the page — no stray
// highlight leftovers, no site CSS/CSP collisions, and the box never appears in a
// screenshot (the DevTools overlay is not composited into page captures). The domain is
// enabled lazily by `send` (see domains.ts), like DOM and Accessibility. When the Overlay
// domain is unavailable the flash simply does not happen and the caller's own cursor paint
// remains the visible affordance; this module never throws and never blocks an action.
import { send } from "./send.js";

export interface HighlightBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How long an action highlight stays up before it is hidden again. */
export const OVERLAY_FLASH_MS = 1_300;

export interface OverlayHighlightParams {
  quads: Array<{ x: number; y: number; width: number; height: number }>;
  showBeyondViewport: boolean;
}

/** CDP params for one box in viewport (CSS pixel) coordinates. Pure, for tests. */
export function overlayHighlightParams(box: HighlightBox): OverlayHighlightParams {
  return {
    quads: [{ x: box.x, y: box.y, width: box.width, height: box.height }],
    showBeyondViewport: true,
  };
}

export interface FlashHighlightDeps {
  sendFn?: (
    debuggee: chrome.debugger.Debuggee,
    method: string,
    params?: object,
    options?: { label?: string; ms?: number },
  ) => Promise<unknown>;
  schedule?: (run: () => void, ms: number) => unknown;
}

function valid(box: HighlightBox): boolean {
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

/**
 * Flashes `box` through the DevTools overlay, then hides it after OVERLAY_FLASH_MS.
 * Fire-and-forget by design: resolves true when the highlight was sent, false whenever the
 * Overlay domain is unavailable or the box is not drawable. Never rejects.
 */
export async function flashHighlight(
  debuggee: chrome.debugger.Debuggee,
  box: HighlightBox,
  deps: FlashHighlightDeps = {},
): Promise<boolean> {
  if (!valid(box)) return false;
  const sendFn = deps.sendFn ?? send;
  const schedule = deps.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  try {
    await sendFn(debuggee, "Overlay.highlightRect", overlayHighlightParams(box), {
      label: "overlayHighlight",
      ms: 2_000,
    });
  } catch {
    return false;
  }
  schedule(() => {
    void Promise.resolve(
      sendFn(debuggee, "Overlay.hideHighlight", undefined, {
        label: "overlayHighlight",
        ms: 2_000,
      }),
    ).catch(() => undefined);
  }, OVERLAY_FLASH_MS);
  return true;
}
