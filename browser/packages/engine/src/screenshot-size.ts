// Vision models pay for every pixel: screenshots are scaled down until their longest side is at
// most 1200 px, while the viewport coordinates reported to the agent stay in CSS pixels. Pass
// {fullSize: true} when a task genuinely needs the native-resolution image.

export const SCREENSHOT_MAX_DIMENSION = 1200;

export interface ScreenshotFit {
  /** Scale to hand Chrome's capture clip (1 when no resize is needed). */
  scale: number;
  /** Resulting image size in device pixels. */
  width: number;
  height: number;
  resized: boolean;
}

export function fitScreenshot(
  width: number,
  height: number,
  options: { fullSize?: boolean; maxDimension?: number } = {},
): ScreenshotFit {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  const max = Math.max(1, Number(options.maxDimension) || SCREENSHOT_MAX_DIMENSION);
  const longest = Math.max(w, h);
  if (options.fullSize === true || longest <= max || longest <= 0)
    return {
      scale: 1,
      width: Math.max(1, Math.round(w)),
      height: Math.max(1, Math.round(h)),
      resized: false,
    };
  const scale = max / longest;
  return {
    scale,
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    resized: true,
  };
}

/**
 * The Page.captureScreenshot `clip` for a viewport-sized screenshot, or undefined when the image
 * is already within the limit and should be captured exactly as before.
 */
export function screenshotClip(
  width: number,
  height: number,
  options: { fullSize?: boolean; maxDimension?: number; x?: number; y?: number } = {},
): { x: number; y: number; width: number; height: number; scale: number } | undefined {
  const fit = fitScreenshot(width, height, options);
  if (!fit.resized) return undefined;
  return {
    x: options.x ?? 0,
    y: options.y ?? 0,
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    scale: fit.scale,
  };
}
