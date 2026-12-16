// Option matching: reads walk exact -> normalized -> folded -> stem, while writes refuse loose
// matches and return the structured option_unclear with the candidates instead of guessing.
import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { optionPickSource, pickOption } from "../dist/option-match.js";
import { browserControlsApi } from "../dist/code-api-controls.js";

const options = [
  { value: "us", label: "United States" },
  { value: "x-cafe", label: "Café" },
  { value: "x-berry", label: "Berry" },
  { value: "x-category", label: "Category" },
];

test("reads resolve exact, normalized, folded and stemmed matches in tier order", () => {
  const exact = pickOption(options, "United States");
  assert.equal(exact.status, "ok");
  assert.equal(exact.tier, "exact");
  assert.equal(exact.option.value, "us");

  const normalized = pickOption(options, "  united_states  ");
  assert.equal(normalized.status, "ok");
  assert.equal(normalized.tier, "normalized");
  assert.equal(normalized.option.value, "us");

  const folded = pickOption(options, "Cafe");
  assert.equal(folded.status, "ok");
  assert.equal(folded.tier, "folded");
  assert.equal(folded.option.value, "x-cafe");

  const stemmed = pickOption(options, "Categories");
  assert.equal(stemmed.status, "ok");
  assert.equal(stemmed.tier, "stem");
  assert.equal(stemmed.option.value, "x-category");

  const plural = pickOption(options, "Berries");
  assert.equal(plural.status, "ok");
  assert.equal(plural.tier, "stem");
  assert.equal(plural.option.value, "x-berry");
});

test("writes accept exact and normalized but refuse loose folded/stem matches", () => {
  assert.equal(pickOption(options, "United States", { write: true }).status, "ok");
  assert.equal(pickOption(options, "united_states", { write: true }).status, "ok");

  const folded = pickOption(options, "Cafe", { write: true });
  assert.equal(folded.status, "option_unclear");
  assert.deepEqual(
    folded.options.map((item) => item.value),
    ["x-cafe"],
  );
  const stemmed = pickOption(options, "Categories", { write: true });
  assert.equal(stemmed.status, "option_unclear");
  assert.deepEqual(
    stemmed.options.map((item) => item.value),
    ["x-category"],
  );
});

test("an ambiguous write or read is option_unclear with every candidate", () => {
  const two = [
    { value: "a", label: "Red" },
    { value: "b", label: "red" },
  ];
  for (const write of [true, false]) {
    const result = pickOption(two, "RED", { write });
    assert.equal(result.status, "option_unclear");
    assert.deepEqual(
      result.options.map((item) => item.value),
      ["a", "b"],
    );
  }
});

test("a value with no match is option_not_found and lists the offered options", () => {
  const result = pickOption(options, "purple", { write: true });
  assert.equal(result.status, "option_not_found");
  assert.equal(result.options.length, options.length);
});

test("the embedded source runs standalone in page code", () => {
  const embedded = new Function(`${optionPickSource()}\nreturn pickOption;`)();
  const result = embedded(options, "Cafe");
  assert.equal(result.status, "ok");
  assert.equal(result.option.value, "x-cafe");
  assert.match(browserControlsApi, /pickOption\(entries, want, \{mode: 'write'\}\)/);
  assert.match(browserControlsApi, /code: 'option_unclear'/);
});

function loadControls(html) {
  const page = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const { document } = page;
  for (const el of document.querySelectorAll("*"))
    el.getBoundingClientRect = () => ({
      width: 10,
      height: 10,
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
      x: 0,
      y: 0,
    });
  const start = browserControlsApi.indexOf("function __pageOptionPick(");
  const end = browserControlsApi.indexOf("\n// Frames worth reading", start);
  const source = browserControlsApi.slice(start, end);
  const run = new Function(
    "document",
    "getComputedStyle",
    "Event",
    `${source}; return (arg) => __pageOptionPick(arg);`,
  )(document, () => ({ visibility: "visible", display: "block", opacity: "1" }), page.Event);
  return { document, run };
}

test("select mode refuses a loose write with option_unclear and selects a strict match", () => {
  const html =
    '<select data-v-a41c7e22="t1"><option value="x-cafe">Café</option><option value="x-berry">Berry</option></select>';
  const { document, run } = loadControls(html);
  const select = document.querySelector("select");
  for (const option of select.options) {
    option.label = option.textContent;
    option.text = option.textContent;
  }
  let changes = 0;
  select.addEventListener("change", () => {
    changes += 1;
  });
  const loose = run({ mode: "select", token: "t1", values: ["Cafe"] });
  assert.equal(loose.unclear, true);
  assert.equal(loose.code, "option_unclear");
  assert.deepEqual(loose.options, ["Café"]);
  assert.equal(changes, 0, "nothing was selected on a loose write");
  const exact = run({ mode: "select", token: "t1", values: ["Café"] });
  assert.deepEqual(exact.selected, ["Café"]);
  assert.equal(changes, 1);
});
