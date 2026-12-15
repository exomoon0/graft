// A compact, zero-dependency terminal QR encoder (byte mode, EC level M, versions 1-10)
// for `graft handoff --qr`: huge handoff URLs are meant to be scanned from one machine to a
// phone, and a QR is the one input a phone can take without a network round trip through a
// shell. Standard QR construction (Thonky/nayuki layout): Reed-Solomon over GF(256), all
// eight masks scored with the four penalty rules, format and version BCH info computed.

// Per-version (EC level M): [data codewords, EC codewords per block, block groups as
// [count, dataCodewordsPerBlock][]]. Byte-mode capacities: 14, 26, 42, 62, 84, 106, 122,
// 152, 180, 213 at versions 1-10.
const EC_M: Record<number, { data: number; ec: number; groups: [number, number][] }> = {
  1: { data: 16, ec: 10, groups: [[1, 16]] },
  2: { data: 28, ec: 16, groups: [[1, 28]] },
  3: { data: 44, ec: 26, groups: [[1, 44]] },
  4: { data: 64, ec: 18, groups: [[2, 32]] },
  5: { data: 86, ec: 24, groups: [[2, 43]] },
  6: { data: 108, ec: 16, groups: [[4, 27]] },
  7: { data: 124, ec: 18, groups: [[4, 31]] },
  8: {
    data: 154,
    ec: 22,
    groups: [
      [2, 38],
      [2, 39],
    ],
  },
  9: {
    data: 182,
    ec: 22,
    groups: [
      [3, 36],
      [2, 37],
    ],
  },
  10: {
    data: 216,
    ec: 26,
    groups: [
      [2, 54],
      [2, 55],
    ],
  },
};

const ALIGNMENT: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const MAX_BYTES = 213;

/** The QR matrix (true = dark module), without a quiet zone. Throws when the text is too long. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_BYTES)
    throw new Error(`text is ${bytes.length} bytes; the largest supported QR holds ${MAX_BYTES}`);
  const version = versionFor(bytes.length);
  const codewords = buildCodewords(bytes, version);
  let best: boolean[][] | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const matrix = buildMatrix(version, codewords, mask);
    const score = penalty(matrix);
    if (score < bestScore) {
      bestScore = score;
      best = matrix;
    }
  }
  return best as boolean[][];
}

/** The version whose EC-M byte capacity fits `length` bytes (length already bounded). */
export function versionFor(length: number): number {
  for (let version = 1; version <= 10; version++) {
    const capacityBits = (EC_M[version] as (typeof EC_M)[number]).data * 8;
    const headerBits = version < 10 ? 12 : 20;
    if (length * 8 + headerBits <= capacityBits) return version;
  }
  return 10;
}

/** Data bits (mode + length + bytes) padded to data codewords with the EC 11 pad pattern. */
function buildCodewords(bytes: Uint8Array, version: number): number[] {
  const dataTotal = (EC_M[version] as (typeof EC_M)[number]).data;
  const bits: number[] = [];
  const push = (value: number, width: number): void => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  const capacity = dataTotal * 8;
  push(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (bits[i + j] ?? 0);
    out.push(byte);
  }
  for (let pad = 0xec; out.length < dataTotal; pad ^= 0xec ^ 0x11) out.push(pad);
  return interleaveWithEc(out, version);
}

/** GF(256) arithmetic (primitive polynomial 0x11d) for Reed-Solomon. */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255] as number;

function gfMultiply(a: number, b: number): number {
  return a && b ? (GF_EXP[(GF_LOG[a] as number) + (GF_LOG[b] as number)] as number) : 0;
}

/** Splits data codewords into EC blocks, appends each block's ECC, and interleaves both. */
function interleaveWithEc(data: number[], version: number): number[] {
  const spec = EC_M[version] as (typeof EC_M)[number];
  const blocks: number[][] = [];
  let at = 0;
  for (const [count, size] of spec.groups)
    for (let i = 0; i < count; i++) blocks.push(data.slice(at, (at += size)));
  const eccs = blocks.map((block) => reedSolomon(block, spec.ec));
  const out: number[] = [];
  const longest = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < longest; i++)
    for (const block of blocks) if (i < block.length) out.push(block[i] as number);
  for (let i = 0; i < spec.ec; i++) for (const ecc of eccs) out.push(ecc[i] as number);
  return out;
}

function reedSolomon(data: number[], ecLength: number): number[] {
  let generator = [1];
  for (let i = 0; i < ecLength; i++) {
    const next = new Array<number>(generator.length + 1).fill(0);
    for (let j = 0; j < generator.length; j++) {
      next[j] = (next[j] as number) ^ gfMultiply(generator[j] as number, GF_EXP[i] as number);
      next[j + 1] = (next[j + 1] as number) ^ (generator[j] as number);
    }
    generator = next;
  }
  const remainder = new Array<number>(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() as number);
    remainder.push(0);
    for (let i = 0; i < ecLength; i++)
      remainder[i] = (remainder[i] as number) ^ gfMultiply(generator[i + 1] as number, factor);
  }
  return remainder;
}

interface Canvas {
  size: number;
  dark: boolean[][];
  reserved: boolean[][];
}

function blankCanvas(version: number): Canvas {
  const size = version * 4 + 17;
  return {
    size,
    dark: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
    reserved: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
  };
}

function setModule(c: Canvas, x: number, y: number, dark: boolean): void {
  if (x < 0 || y < 0 || x >= c.size || y >= c.size) return;
  c.dark[y] = c.dark[y] as boolean[];
  (c.dark[y] as boolean[])[x] = dark;
  (c.reserved[y] as boolean[])[x] = true;
}

function drawAlignmentGrid(c: Canvas, version: number): void {
  const centers = ALIGNMENT[version] as number[];
  for (const x of centers)
    for (const y of centers) {
      const overlapsFinder =
        (x <= 8 && y <= 8) || (x >= c.size - 9 && y <= 8) || (x <= 8 && y >= c.size - 9);
      if (!overlapsFinder) drawAlignment(c, x, y);
    }
}

function reserveFormatAreas(c: Canvas, version: number): void {
  // Reserve format/version areas and place the dark module. The timing row/column
  // crossings (i === 6) keep their timing modules: format bits skip row/column 6.
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setModule(c, 8, i, false);
      setModule(c, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setModule(c, c.size - 1 - i, 8, false);
    setModule(c, 8, c.size - 1 - i, false);
  }
  setModule(c, 8, c.size - 8, true);
  if (version >= 7)
    for (let i = 0; i < 18; i++) {
      setModule(c, c.size - 11 + (i % 3), Math.floor(i / 3), false);
      setModule(c, Math.floor(i / 3), c.size - 11 + (i % 3), false);
    }
}

function drawFunctionPatterns(c: Canvas, version: number): void {
  for (let i = 0; i < c.size; i++) {
    setModule(c, i, 6, i % 2 === 0);
    setModule(c, 6, i, i % 2 === 0);
  }
  drawFinder(c, 3, 3);
  drawFinder(c, c.size - 4, 3);
  drawFinder(c, 3, c.size - 4);
  drawAlignmentGrid(c, version);
  reserveFormatAreas(c, version);
}

function drawFinder(c: Canvas, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy++)
    for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      // dist 4: separator (light), 3: dark ring, 2: light ring, 0-1: dark core.
      setModule(c, cx + dx, cy + dy, dist < 2 || dist === 3);
    }
}

function drawAlignment(c: Canvas, cx: number, cy: number): void {
  for (let dy = -2; dy <= 2; dy++)
    for (let dx = -2; dx <= 2; dx++)
      setModule(c, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function placeData(c: Canvas, codewords: number[], mask: number): void {
  const bits: number[] = [];
  for (const byte of codewords) for (let i = 7; i >= 0; i--) bits.push((byte >>> i) & 1);
  let at = 0;
  let upward = true;
  for (let col = c.size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < c.size; step++) {
      const y = upward ? c.size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const x = col - dx;
        if ((c.reserved[y] as boolean[])[x]) continue;
        let dark = at < bits.length ? bits[at] === 1 : false;
        at++;
        if (maskBit(mask, x, y)) dark = !dark;
        setModule(c, x, y, dark);
      }
    }
    upward = !upward;
  }
}

/** 15-bit format information for EC level M (bits 00) and a mask, BCH(15,5) masked. */
export function formatInfoBits(mask: number): number {
  const data = mask; // EC level M = 00, so the 5 data bits are 00||mask.
  let remainder = data;
  for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  return (((data << 10) | remainder) ^ 0x5412) & 0x7fff;
}

/** 18-bit version information (versions >= 7), BCH(18,6) with generator 0x1f25. */
export function versionInfoBits(version: number): number {
  let remainder = version;
  for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  return (version << 12) | remainder;
}

function drawFormatAndVersion(c: Canvas, version: number, mask: number): void {
  const bits = formatInfoBits(mask);
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    const dark = bit(i);
    if (i < 6) setModule(c, 8, i, dark);
    else if (i < 8) setModule(c, 8, i + 1, dark);
    else setModule(c, 8, c.size - 15 + i, dark);
    if (i < 8) setModule(c, c.size - 1 - i, 8, dark);
    else if (i === 8) setModule(c, 7, 8, dark);
    else setModule(c, 14 - i, 8, dark);
  }
  setModule(c, 8, c.size - 8, true);
  if (version >= 7) {
    const info = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((info >>> i) & 1) === 1;
      setModule(c, c.size - 11 + (i % 3), Math.floor(i / 3), dark);
      setModule(c, Math.floor(i / 3), c.size - 11 + (i % 3), dark);
    }
  }
}

function buildMatrix(version: number, codewords: number[], mask: number): boolean[][] {
  const canvas = blankCanvas(version);
  drawFunctionPatterns(canvas, version);
  placeData(canvas, codewords, mask);
  drawFormatAndVersion(canvas, version, mask);
  return canvas.dark;
}

/** The four ISO penalty rules (N1=3, N2=3, N3=40, N4=10), lower is better. */
function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  const lines: boolean[][] = [];
  for (let i = 0; i < size; i++) {
    lines.push(m[i] as boolean[]);
    lines.push(m.map((row) => row[i] as boolean));
  }
  for (const line of lines) score += runPenalty(line) + finderLikePenalty(line);
  for (let y = 0; y < size - 1; y++)
    for (let x = 0; x < size - 1; x++) {
      const cell = (m[y] as boolean[])[x] as boolean;
      if (
        cell === ((m[y] as boolean[])[x + 1] as boolean) &&
        cell === ((m[y + 1] as boolean[])[x] as boolean) &&
        cell === ((m[y + 1] as boolean[])[x + 1] as boolean)
      )
        score += 3;
    }
  let darkCount = 0;
  for (const row of m) for (const cell of row) if (cell) darkCount++;
  const percent = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

function runPenalty(line: boolean[]): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) run++;
    else {
      if (run >= 5) score += run - 2;
      run = 1;
    }
  }
  return score;
}

/** The finder-like ratio pattern 1011101 in one 7-module window. */
function isFinderLikeWindow(window: boolean[]): boolean {
  return (
    window[0] === true &&
    window[1] === false &&
    window[2] === true &&
    window[3] === true &&
    window[4] === true &&
    window[5] === false &&
    window[6] === true
  );
}

function finderLikePenalty(line: boolean[]): number {
  let score = 0;
  for (let i = 0; i + 7 <= line.length; i++) {
    if (!isFinderLikeWindow(line.slice(i, i + 7))) continue;
    const beforeLight = i >= 4 && !line.slice(i - 4, i).some(Boolean);
    const afterLight = i + 11 <= line.length && !line.slice(i + 7, i + 11).some(Boolean);
    if (beforeLight || afterLight) score += 40;
  }
  return score;
}

/**
 * The scannable terminal rendering: a two-module quiet zone, each module two terminal
 * cells wide so blocks stay square on screen. Lines are equal-length, no trailing spaces
 * trimmed inside rows (a light edge is the quiet zone a scanner needs).
 */
export function terminalQr(text: string): string {
  const matrix = qrMatrix(text);
  const quiet = 2;
  const size = matrix.length + quiet * 2;
  const lines: string[] = [];
  for (let y = -quiet; y < matrix.length + quiet; y++) {
    let line = "";
    for (let x = -quiet; x < size - quiet; x++) {
      const dark =
        y >= 0 && x >= 0 && y < matrix.length && x < matrix.length
          ? (matrix[y] as boolean[])[x]
          : false;
      line += dark ? "██" : "  ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
