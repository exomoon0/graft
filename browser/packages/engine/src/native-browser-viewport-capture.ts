// One viewport capture, retried once when the grab straddled a commit. Kept apart from the
// observation file so the state code stays about state.
import { send } from "./cdp/send.js";
import { viewportFingerprint } from "./native-browser-navigation.js";
import { screenshotClip } from "./screenshot-size.js";

interface Capture {
  viewport: { width: number; height: number };
  scrollX: number;
  scrollY: number;
  fingerprint: string;
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
}
export interface ViewportShotOptions {
  /** Keep the image at native resolution instead of scaling its long side to 1200 px. */
  fullSize?: boolean;
}

export async function captureViewport(
  debuggee: chrome.debugger.Debuggee,
  format: "jpeg" | "png" = "jpeg",
  options: ViewportShotOptions = {},
): Promise<Capture> {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await readViewport(debuggee, format, options);
    } catch (error) {
      failure = error;
      // One retry when the capture straddled a commit. A second miss is still stale.
      if (attempt === 1 || !(error instanceof Error) || error.message !== "STALE_REF") throw error;
    }
  }
  throw failure;
}

async function readViewport(
  debuggee: chrome.debugger.Debuggee,
  format: "jpeg" | "png" = "jpeg",
  options: ViewportShotOptions = {},
): Promise<Capture> {
  const metrics = (await send(debuggee, "Page.getLayoutMetrics", undefined, {
    label: "captureViewport",
  })) as {
    cssVisualViewport?: {
      clientWidth?: number;
      clientHeight?: number;
      pageX?: number;
      pageY?: number;
    };
  };
  await send(debuggee, "Page.enable", undefined, { label: "captureViewport" });
  const fingerprint = await viewportFingerprint(debuggee);
  const view = metrics.cssVisualViewport ?? {};
  const width = Math.floor(view.clientWidth ?? 0),
    height = Math.floor(view.clientHeight ?? 0);
  const clip = screenshotClip(width, height, {
    fullSize: options.fullSize === true,
    x: view.pageX ?? 0,
    y: view.pageY ?? 0,
  });
  const capture = (await send(
    debuggee,
    "Page.captureScreenshot",
    format === "png"
      ? { format: "png", captureBeyondViewport: false, ...(clip ? { clip } : {}) }
      : { format: "jpeg", quality: 60, captureBeyondViewport: false, ...(clip ? { clip } : {}) },
    { label: "captureViewport" },
  )) as { data?: string };
  const maxBytes = format === "png" ? 4_000_000 : 1_500_000;
  if (!capture.data || width < 1 || height < 1 || capture.data.length > maxBytes)
    throw new Error("UNSUPPORTED");
  if ((await viewportFingerprint(debuggee)) !== fingerprint) throw new Error("STALE_REF");
  return {
    viewport: { width, height },
    scrollX: view.pageX ?? 0,
    scrollY: view.pageY ?? 0,
    fingerprint,
    mimeType: format === "png" ? "image/png" : "image/jpeg",
    dataBase64: capture.data,
  };
}
