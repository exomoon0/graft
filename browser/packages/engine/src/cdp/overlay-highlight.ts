// DevTools Overlay highlight for an action target: Chrome's own `Overlay.highlightRect`
// draws the box (a 1.3 s flash here), so no DOM node of ours lands in the page — no stray
// highlight leftovers, no site CSS/CSP collisions, and the box never appears in a
// screenshot (the DevTools overlay is not composited into page captures). When the Overlay
// domain is unavailable the flash simply does not happen and the caller's own cursor paint
// remains the visible affordance; this module never throws and never blocks an action.
//
// The flash sends raw `chrome.debugger.sendCommand` calls raced against a short timeout
// instead of going through send()'s single-flight: a cosmetic highlight must never wedge
// the tab it decorates. On a hidden/background page in headless Chrome an Overlay command
// can pend indefinitely (the overlay controller waits for a compositor frame that never
// arrives); through send() that would mark the tab stuck until Chrome answers and poison
// every later action on it. Racing and abandoning keeps the worst case a leaked pending
// command Chrome eventually drops, with the tab's real traffic untouched.
export interface HighlightBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How long an action highlight stays up before it is hidden again. */
export const OVERLAY_FLASH_MS = 1_300;

/** Bound for one raw Overlay command before it is abandoned. */
export const OVERLAY_COMMAND_TIMEOUT_MS = 2_000;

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
  ) => Promise<unknown>;
  schedule?: (run: () => void, ms: number) => unknown;
  /** Per-command abandon bound; tests shrink it. */
  timeoutMs?: number;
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

/** Flashes a measured element box offset into top-level viewport coordinates. */
export function flashMeasuredHighlight(
  debuggee: chrome.debugger.Debuggee,
  measured: HighlightBox,
  offset: { offsetX: number; offsetY: number },
  deps: FlashHighlightDeps = {},
): Promise<boolean> {
  return flashHighlight(
    debuggee,
    { ...measured, x: measured.x + offset.offsetX, y: measured.y + offset.offsetY },
    deps,
  );
}

/**
 * One raw Overlay command, abandoned after `timeoutMs` when Chrome never answers. Never
 * rejects: true only when the command answered in time.
 */
async function overlayCommand(
  sendFn: NonNullable<FlashHighlightDeps["sendFn"]>,
  debuggee: chrome.debugger.Debuggee,
  method: string,
  params: object | undefined,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve(sendFn(debuggee, method, params)).then(
        () => true,
        () => false,
      ),
      abandoned,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Flashes `box` through the DevTools overlay, then hides it after OVERLAY_FLASH_MS.
 * Fire-and-forget by design: resolves true when the highlight was sent, false whenever the
 * Overlay domain is unavailable, a command is abandoned, or the box is not drawable.
 * Never rejects, never touches the tab's send() single-flight.
 */
export async function flashHighlight(
  debuggee: chrome.debugger.Debuggee,
  box: HighlightBox,
  deps: FlashHighlightDeps = {},
): Promise<boolean> {
  if (!valid(box)) return false;
  const sendFn =
    deps.sendFn ??
    ((target: chrome.debugger.Debuggee, method: string, params?: object) =>
      chrome.debugger.sendCommand(target, method, params as never) as Promise<unknown>);
  const schedule = deps.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const timeoutMs = deps.timeoutMs ?? OVERLAY_COMMAND_TIMEOUT_MS;
  if (!(await overlayCommand(sendFn, debuggee, "Overlay.enable", undefined, timeoutMs)))
    return false;
  if (
    !(await overlayCommand(
      sendFn,
      debuggee,
      "Overlay.highlightRect",
      overlayHighlightParams(box),
      timeoutMs,
    ))
  )
    return false;
  schedule(() => {
    void overlayCommand(sendFn, debuggee, "Overlay.hideHighlight", undefined, timeoutMs);
  }, OVERLAY_FLASH_MS);
  return true;
}
