import assert from "node:assert/strict";
import test from "node:test";
import {
  onceCheckWarning,
  fetchBodyWarning,
  undeclaredAssignments,
  withListenDirective,
} from "../dist/routine-tool.js";
import { isListening } from "../dist/routine-listeners.js";

test("a bare use listen line becomes the quoted directive, so the check listens instead of failing", () => {
  const fixed = withListenDirective("use listen; const p = await browser.openTab(url);");
  assert.equal(fixed, '"use listen"; const p = await browser.openTab(url);');
  assert.ok(isListening({ check: fixed }));
  assert.equal(withListenDirective('"use listen"; x'), '"use listen"; x');
  assert.equal(
    withListenDirective("const uselisten = 1; uselisten"),
    "const uselisten = 1; uselisten",
  );
});

test("a once schedule with a plain check is flagged; snipe and polling are not", () => {
  const once = { kind: "once", atUtc: "2026-12-01T09:00:00.000Z", timeZone: "UTC" };
  const interval = { kind: "interval", everyMinutes: 1 };
  assert.match(onceCheckWarning({ check: "x ? {x} : false", schedule: once }), /one time only/);
  assert.equal(
    onceCheckWarning({ check: "return await browser.snipe({at})", schedule: once }),
    null,
  );
  assert.equal(onceCheckWarning({ check: "x ? {x} : false", schedule: interval }), null);
  assert.equal(onceCheckWarning({ check: null, schedule: once }), null);
});

test("a check that assigns a name it never declares is caught before it fails every run", () => {
  const broken =
    "const r = await p.read();\nconst m = r.text.match(/x\\s*([\\d,]+)/);\n" +
    "if (m && !notified) {\n  notified = true;\n  return {m};\n}\nreturn false;";
  assert.deepEqual(undeclaredAssignments(broken), ["notified"]);
  assert.deepEqual(undeclaredAssignments("let seen = 0; seen++; seen += 1; seen"), []);
  assert.deepEqual(undeclaredAssignments("var a; a = 1; let {b, c} = o; b = 2; a"), []);
  assert.deepEqual(undeclaredAssignments("const f = (x, y = 1) => { x = 2; return x; }; f(1)"), []);
  assert.deepEqual(undeclaredAssignments("for (const item of xs) { item.ok = true; } xs"), []);
  assert.deepEqual(
    undeclaredAssignments("async function f(a) { a = 1; } try {} catch (e) { e = 0; }"),
    [],
  );
  assert.deepEqual(undeclaredAssignments("const o = {a: 1}; o.a = 2; o['b'] = 3; o"), []);
  assert.deepEqual(undeclaredAssignments("x === 1 ? 'a = b' : `c = ${d}` // e = f"), []);
  assert.deepEqual(undeclaredAssignments("globalThis.seen = true; count = (count ?? 0) + 1"), [
    "count",
  ]);
});

test("literal markup, comments and regexes cannot assign variables", () => {
  assert.deepEqual(
    undeclaredAssignments(
      'const re = /class="a-offscreen"[^>]*>/; const url = "https://test/?x=1"; ' +
        "/* bad = 2 */ const html = `data=1`; // seen = 1\n actual = total / 2;",
    ),
    ["actual"],
  );
  assert.match(fetchBodyWarning("const r = await browser.fetch(url); return r.body"), /\.text/);
  assert.match(fetchBodyWarning("return (await browser.fetch(url)).body"), /\.text/);
  assert.equal(
    fetchBodyWarning("const r = await browser.fetch(url); return document.body || r.text"),
    null,
  );
});
