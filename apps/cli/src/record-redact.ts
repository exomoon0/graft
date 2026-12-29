// Export-time opaque pixel-redaction rectangles for `graft record` exports (MP4, GIF, PNG).
// Produces deterministic ffmpeg `drawbox` filter expressions so sensitive pixels never leak.

export interface RedactionRect {
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

const DEFAULT_COLOR = "black";
const COLOR_RE = /^[a-zA-Z]+$|^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;

/** Parse one or more `x,y,w,h` (or `x,y,w,h:color`) rectangle specs. */
export function parseRedactionRects(specs: readonly string[]): RedactionRect[] {
  return specs.map((raw) => {
    const [geom = "", colorRaw] = raw.trim().split(":");
    const parts = geom.split(",").map((part) => Number(part.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --redact rectangle "${raw}": expected x,y,w,h`);
    }
    const [x, y, width, height] = parts as [number, number, number, number];
    if (x < 0 || y < 0 || width <= 0 || height <= 0) {
      throw new Error(
        `Invalid --redact rectangle "${raw}": x/y must be >= 0 and width/height must be > 0`,
      );
    }
    const color = colorRaw ? colorRaw.trim() : DEFAULT_COLOR;
    if (!COLOR_RE.test(color)) {
      throw new Error(`Invalid --redact color "${color}" in "${raw}"`);
    }
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      ...(color !== DEFAULT_COLOR ? { color } : {}),
    };
  });
}

/** Build an ffmpeg opaque `drawbox` filter chain for MP4, GIF, or PNG export redaction. */
export function buildFfmpegRedactionFilter(rects: readonly RedactionRect[]): string {
  if (!rects.length) return "";
  return rects
    .map((rect) => {
      const color = rect.color ?? DEFAULT_COLOR;
      const x = Math.max(0, Math.round(rect.x));
      const y = Math.max(0, Math.round(rect.y));
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      // t=fill draws a solid opaque rectangle (no blending/blur reversal possible).
      return `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}@1:t=fill`;
    })
    .join(",");
}

/** Compose an existing `-vf` filter string with opaque redaction boxes. */
export function appendRedactionFilter(
  existingFilter: string | undefined,
  rects: readonly RedactionRect[],
): string {
  const redaction = buildFfmpegRedactionFilter(rects);
  if (!redaction) return existingFilter ?? "";
  if (!existingFilter?.trim()) return redaction;
  return `${existingFilter.trim()},${redaction}`;
}
