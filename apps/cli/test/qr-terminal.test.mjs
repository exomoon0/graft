// graft handoff --qr: the zero-dependency terminal QR encoder. Byte mode, EC level M,
// versions 1-10: structural checks on the matrix (size, finder patterns, timing, quiet
// zone, format/version BCH heads) and on the rendered terminal block. Pure functions:
// nothing here launches a browser or touches the network.
import assert from "node:assert/strict";
import test from "node:test";
import {
  formatInfoBits,
  qrMatrix,
  terminalQr,
  versionFor,
  versionInfoBits,
} from "../dist/qr-terminal.js";

function finderAt(m, cx, cy) {
  // The 7x7 finder pattern centred at (cx, cy): dark ring, light ring, dark 3x3 core.
  for (let dy = -3; dy <= 3; dy++)
    for (let dx = -3; dx <= 3; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      assert.equal(m[cy + dy][cx + dx], dist !== 2, `finder module ${dx},${dy}`);
    }
}

test("matrix is square, sized by version, with finder patterns and timing", () => {
  const m = qrMatrix("https://abc.trycloudflare.com/h/tok");
  const size = m.length;
  assert.equal(size, 29); // 34 bytes fits EC-M version 3 (capacity 42), not version 2 (26)
  for (const row of m) assert.equal(row.length, size);
  finderAt(m, 3, 3);
  finderAt(m, size - 4, 3);
  finderAt(m, 3, size - 4);
  // Timing row/column 6 alternates dark/light between the finders.
  for (let i = 8; i < size - 8; i++) {
    assert.equal(m[6][i], i % 2 === 0, `timing row at ${i}`);
    assert.equal(m[i][6], i % 2 === 0, `timing col at ${i}`);
  }
  // Dark module is always set.
  assert.equal(m[size - 8][8], true);
});

test("version selection follows EC-M byte capacities", () => {
  assert.equal(versionFor(1), 1);
  assert.equal(versionFor(14), 1);
  assert.equal(versionFor(15), 2);
  assert.equal(versionFor(42), 3);
  assert.equal(versionFor(43), 4);
  assert.equal(qrMatrix("x".repeat(14)).length, 21);
  assert.equal(qrMatrix("x".repeat(15)).length, 25);
  assert.throws(() => qrMatrix("x".repeat(214)), /largest supported QR/);
});

test("format and version BCH heads are the standard values", () => {
  // EC level M, mask 0: the 5 data bits are 00000, so the masked BCH result is the mask.
  assert.equal(formatInfoBits(0), 0x5412);
  // All eight masks give distinct 15-bit values.
  assert.equal(new Set(Array.from({ length: 8 }, (_, i) => formatInfoBits(i))).size, 8);
  // Version info: top 6 bits are the version itself.
  for (const version of [7, 8, 9, 10]) assert.equal(versionInfoBits(version) >>> 12, version);
});

test("terminal rendering: equal lines, quiet zone, two cells per module", () => {
  const text = terminalQr("https://example.com/handoff/abc");
  const lines = text.split("\n");
  const width = lines[0].length;
  assert.ok(lines.length >= 25);
  for (const line of lines) assert.equal(line.length, width);
  // Quiet zone: the first rendered row is entirely light.
  assert.ok(!lines[0].includes("█"));
  assert.ok(!lines[lines.length - 1].includes("█"));
  // Finder cores render as full blocks.
  assert.ok(text.includes("██"));
  // Same input, same output (deterministic mask choice).
  assert.equal(terminalQr("https://example.com/handoff/abc"), text);
});
