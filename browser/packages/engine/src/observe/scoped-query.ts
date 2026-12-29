// Pre-clip `|` query parsing and transform-propagating `>>` (iframe) / `>>>` (shadow root)
// coordinate projection helpers for compact snapshots and hit-testing.

export type ChainCombinator = "root" | "iframe" | "shadow";

export interface ScopedQuerySegment {
  combinator: ChainCombinator;
  selector: string;
}

export interface ParsedScopedQuery {
  segments: ScopedQuerySegment[];
  /** Optional trailing `| <query>` filter applied before clipping rows/lines. */
  preClipQuery?: string;
}

/**
 * Parse a selector chain with `>>` (same-origin iframe), `>>>` (open shadow root),
 * and an optional trailing `|` pre-clip filter query.
 */
export function parseScopedQuery(input: string): ParsedScopedQuery {
  const pipeIdx = findUnquotedPipe(input);
  const rawChain = pipeIdx >= 0 ? input.slice(0, pipeIdx).trim() : input.trim();
  const rawFilter = pipeIdx >= 0 ? input.slice(pipeIdx + 1).trim() : "";
  const segments = splitChainSegments(rawChain);
  return {
    segments,
    ...(rawFilter ? { preClipQuery: rawFilter } : {}),
  };
}

function findUnquotedPipe(input: string): number {
  let quote: string | undefined;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "|") return i;
  }
  return -1;
}

function splitChainSegments(raw: string): ScopedQuerySegment[] {
  if (!raw) return [];
  const out: ScopedQuerySegment[] = [];
  let buf = "";
  let combinator: ChainCombinator = "root";
  let quote: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < raw.length) buf += raw[++i];
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (raw.startsWith(">>>", i)) {
      pushSegment(out, combinator, buf);
      buf = "";
      combinator = "shadow";
      i += 2;
      continue;
    }
    if (raw.startsWith(">>", i)) {
      pushSegment(out, combinator, buf);
      buf = "";
      combinator = "iframe";
      i += 1;
      continue;
    }
    buf += ch;
  }
  pushSegment(out, combinator, buf);
  return out;
}

function pushSegment(out: ScopedQuerySegment[], combinator: ChainCombinator, buf: string): void {
  const selector = buf.trim();
  if (selector) out.push({ combinator, selector });
}

export interface PreClipResult<T> {
  items: T[];
  totalMatched: number;
  clipped: boolean;
}

/**
 * Apply a pre-clip query BEFORE truncating to `limit`, so matching items beyond
 * the clip boundary are retained instead of silently dropped.
 */
export function applyPreClipQuery<T>(
  rows: readonly T[],
  query: string | undefined,
  limit: number,
  textOf: (row: T) => string,
): PreClipResult<T> {
  const max = Math.max(0, Math.floor(limit));
  const needle = (query ?? "").trim().toLowerCase();
  const matched = needle ? rows.filter((row) => textOf(row).toLowerCase().includes(needle)) : rows;
  const items = matched.slice(0, max);
  return {
    items,
    totalMatched: matched.length,
    clipped: matched.length > max,
  };
}

/** 2D affine transform matrix matching DOMMatrix [a, b, c, d, e, f]. */
export interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY_AFFINE: Affine2D = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** Multiply two 2D affine transforms: parent * child. */
export function multiplyAffine(parent: Affine2D, child: Affine2D): Affine2D {
  return {
    a: parent.a * child.a + parent.c * child.b,
    b: parent.b * child.a + parent.d * child.b,
    c: parent.a * child.c + parent.c * child.d,
    d: parent.b * child.c + parent.d * child.d,
    e: parent.a * child.e + parent.c * child.f + parent.e,
    f: parent.b * child.e + parent.d * child.f + parent.f,
  };
}

/** Compose an ordered list of outer-to-inner frame/shadow transforms. */
export function composeTransformChain(transforms: readonly Affine2D[]): Affine2D {
  let acc = IDENTITY_AFFINE;
  for (const t of transforms) acc = multiplyAffine(acc, t);
  return acc;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface Rect2D {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Project a local point through a composed 2D affine transform. */
export function projectPoint(transform: Affine2D, point: Point2D): Point2D {
  return {
    x: transform.a * point.x + transform.c * point.y + transform.e,
    y: transform.b * point.x + transform.d * point.y + transform.f,
  };
}

/** Project a local rect to its axis-aligned bounding rect under a 2D affine transform. */
export function projectRect(transform: Affine2D, rect: Rect2D): Rect2D {
  const corners = [
    projectPoint(transform, { x: rect.x, y: rect.y }),
    projectPoint(transform, { x: rect.x + rect.width, y: rect.y }),
    projectPoint(transform, { x: rect.x, y: rect.y + rect.height }),
    projectPoint(transform, { x: rect.x + rect.width, y: rect.y + rect.height }),
  ];
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    x: minX,
    y: minY,
    width: Math.max(...xs) - minX,
    height: Math.max(...ys) - minY,
  };
}
