// Recorded demonstrations become parameterized read commands (code-api-demonstration.ts): typed
// fills, selects and checks are declared inputs, never literals in the generated code, and
// password steps stay redacted. Pure node: the shipped formatter runs in a vm, and the
// generated function runs against a fake page over the owned catalog fixture (linkedom DOM,
// JSON source). No browser, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { browserDemonstrationApi } from "../dist/code-api-demonstration.js";
import { wrapPageScriptCode } from "../../site-mapper/dist/ability-script-wrap.js";

const here = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const fixtureHtml = readFileSync(join(here, "fixtures", "demonstration-catalog.html"), "utf8");
const catalog = JSON.parse(
  readFileSync(join(here, "fixtures", "demonstration-catalog.json"), "utf8"),
);
// Values from the vm realm carry its prototypes; round-trip them for deepStrictEqual.
const plain = (value) => JSON.parse(JSON.stringify(value));
const STARTED_URL = "http://fixture.local/demonstration-catalog.html";
const PIN_SECRET = "s3cret-pin-value-9182";

function loadFormatter() {
  const context = vm.createContext({ URL, console });
  vm.runInContext(
    browserDemonstrationApi +
      "\n;globalThis.__demoFormat = __demoFormat; globalThis.__demoSchema = __demoSchema; globalThis.__demoSkill = __demoSkill;",
    context,
  );
  return context;
}

const demonstratedSteps = [
  {
    kind: "fill",
    selector: "#q",
    value: "Alpha",
    field: {
      name: "q",
      id: "q",
      label: "Search",
      placeholder: "Search items",
      inputType: "search",
      tag: "input",
    },
  },
  {
    kind: "select",
    selector: "#category",
    value: "all",
    field: {
      name: "category",
      id: "category",
      label: "Category",
      inputType: "select-one",
      tag: "select",
      options: [
        { value: "all", label: "All" },
        { value: "tea", label: "Tea" },
        { value: "coffee", label: "Coffee" },
      ],
    },
  },
  {
    kind: "check",
    selector: "#inStock",
    checked: true,
    field: {
      name: "inStock",
      id: "inStock",
      label: "In stock only",
      inputType: "checkbox",
      tag: "input",
    },
  },
  {
    kind: "fill",
    selector: "#limit",
    value: "10",
    field: { name: "limit", id: "limit", label: "Limit", inputType: "number", tag: "input" },
  },
  {
    kind: "fill",
    selector: "#pin",
    value: PIN_SECRET,
    redacted: true,
    field: { name: "pin", id: "pin", label: "PIN", inputType: "password", tag: "input" },
  },
  { kind: "click", selector: "#search", role: "button", name: "Search" },
];

// A fake page_locator over the fixture DOM. The click binding mirrors the fixture's own inline
// script (same filter), but reads the source array this page was given, so a test can change
// the source value and watch the same inputs answer differently.
class FakePage {
  constructor(source) {
    this.source = source;
    this.url = "about:blank";
    this.load();
  }
  load() {
    const { document } = parseHTML(fixtureHtml);
    this.document = document;
    document.querySelector("#search").addEventListener("click", () => this.render());
  }
  render() {
    const doc = this.document;
    const q = doc.querySelector("#q").value.trim().toLowerCase();
    const categorySelect = doc.querySelector("#category");
    const categoryOption =
      [...categorySelect.querySelectorAll("option")].find(
        (option) => option.selected || option.hasAttribute("selected"),
      ) || categorySelect.querySelector("option");
    const category = categoryOption ? categoryOption.value : "all";
    const inStock = doc.querySelector("#inStock").checked;
    const limit = Number(doc.querySelector("#limit").value);
    let found = this.source.filter(
      (item) =>
        (!q || item.name.toLowerCase().includes(q)) &&
        (category === "all" || item.category === category) &&
        (!inStock || item.stock > 0),
    );
    if (Number.isFinite(limit) && limit > 0) found = found.slice(0, limit);
    doc.querySelector("#results").textContent = found.length
      ? found.map((item) => item.name).join(", ")
      : "No matches";
  }
  async goto(url) {
    this.url = url;
    this.load();
  }
  async title() {
    return this.document.title;
  }
  async read() {
    return { text: this.document.querySelector("#results").textContent || "" };
  }
  locator(selector) {
    const page = this;
    const element = () => {
      const found = page.document.querySelector(selector);
      assert.ok(found, `fixture has ${selector}`);
      return found;
    };
    return {
      async fill(value) {
        element().value = String(value);
      },
      async click() {
        const el = element();
        if (typeof el.click === "function") el.click();
        else el.dispatchEvent(new Event("click"));
      },
      async selectOption(value) {
        const el = element();
        const options = [...el.querySelectorAll("option")];
        for (const option of options) {
          option.selected = false;
          option.removeAttribute("selected");
        }
        for (const option of options) {
          if (option.value !== String(value)) continue;
          option.selected = true;
          option.setAttribute("selected", "selected");
        }
      },
      async check() {
        element().checked = true;
      },
      async uncheck() {
        element().checked = false;
      },
    };
  }
}

function generatedFunction(formatted, page) {
  const context = vm.createContext({ page, URL, console });
  vm.runInContext(formatted.code + `\n;globalThis.__fn = ${formatted.functionName};`, context);
  return context.__fn;
}

function formattedDemo() {
  const { __demoFormat, __demoSchema } = loadFormatter();
  const formatted = __demoFormat(demonstratedSteps, STARTED_URL);
  const schema = __demoSchema(formatted.inputs);
  return {
    formatted: {
      ...formatted,
      inputs: plain(formatted.inputs),
      redacted: plain(formatted.redacted),
    },
    schema: plain(schema),
  };
}

test("the generated command declares typed inputs instead of demonstrated literals", () => {
  const { formatted, schema } = formattedDemo();
  assert.deepEqual(
    formatted.inputs.map(({ name, type, kind, example }) => ({ name, type, kind, example })),
    [
      { name: "q", type: "string", kind: "fill", example: "Alpha" },
      { name: "category", type: "string", kind: "select", example: "all" },
      { name: "inStock", type: "boolean", kind: "check", example: true },
      { name: "limit", type: "number", kind: "fill", example: 10 },
    ],
  );
  assert.deepEqual(schema.required, ["q", "category", "inStock", "limit"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.q.type, "string");
  assert.equal(schema.properties.inStock.type, "boolean");
  assert.equal(schema.properties.limit.type, "number");
  assert.deepEqual(schema.properties.category.enum, ["all", "tea", "coffee"]);
  assert.match(formatted.code, /async function \w+\(inputs\) \{/);
  assert.ok(formatted.code.includes(".fill(inputs.q)"), formatted.code);
  assert.ok(formatted.code.includes(".selectOption(inputs.category)"), formatted.code);
  assert.ok(formatted.code.includes("String(inputs.limit)"), formatted.code);
  assert.ok(formatted.code.includes("inputs.inStock ?"), formatted.code);
  assert.ok(
    formatted.code.includes(".check()") && formatted.code.includes(".uncheck()"),
    formatted.code,
  );
  assert.equal(formatted.code.includes("Alpha"), false, "demonstrated fill value is not a literal");
  assert.equal(formatted.code.includes(".fill("), true);
});

test("password steps are redacted from code, inputs, schema and skill", () => {
  const { __demoSkill } = loadFormatter();
  const { formatted, schema } = formattedDemo();
  assert.deepEqual(formatted.redacted, ["#pin"]);
  assert.equal(
    formatted.inputs.some((input) => input.selector === "#pin"),
    false,
  );
  const skill = __demoSkill({
    startedUrl: STARTED_URL,
    code: formatted.code,
    functionName: formatted.functionName,
    inputs: formatted.inputs,
    inputSchema: schema,
  });
  for (const [where, text] of [
    ["code", formatted.code],
    ["inputs", JSON.stringify(formatted.inputs)],
    ["schema", JSON.stringify(schema)],
    ["skill", JSON.stringify(skill)],
  ]) {
    assert.equal(text.includes(PIN_SECRET), false, `${where} leaked the pin`);
  }
  assert.deepEqual(skill.inputs, schema);
  assert.match(skill.examples, /inputs|"q":"Alpha"|"q": "Alpha"/);
  assert.match(skill.description, /Parameterized inputs: q, category, inStock, limit/);
  assert.deepEqual(plain(skill.demonstration.typed[0]), { field: "q", value: "Alpha" });
});

test("input names come from the field, fall back to the selector, and stay unique", () => {
  const { __demoFormat } = loadFormatter();
  const formatted = __demoFormat(
    [
      { kind: "fill", selector: "#zipCode", value: "110001" },
      { kind: "fill", selector: "#cityA", value: "Pune", field: { label: "City" } },
      { kind: "fill", selector: "#cityB", value: "Goa", field: { label: "City" } },
      { kind: "click", selector: "#go" },
      { kind: "fill", selector: "#zipCode", value: "110002" },
    ],
    STARTED_URL,
  );
  assert.deepEqual(plain(formatted.inputs.map((input) => input.name)), [
    "zipCode",
    "city",
    "city2",
  ]);
});

test("running with different inputs answers differently on the owned fixture", async () => {
  const { formatted } = formattedDemo();
  const run = async (inputs, source = catalog) => {
    const page = new FakePage(source);
    return plain(await generatedFunction(formatted, page)(inputs));
  };
  const all = await run({ q: "Alpha", category: "all", inStock: false, limit: 10 });
  assert.equal(all.text, "Alpha Tea, Alpha Coffee");
  assert.deepEqual(all.inputs, { q: "Alpha", category: "all", inStock: false, limit: 10 });
  const teaOnly = await run({ q: "Alpha", category: "tea", inStock: true, limit: 10 });
  assert.equal(teaOnly.text, "Alpha Tea");
  const firstCoffee = await run({ q: "", category: "coffee", inStock: false, limit: 1 });
  assert.equal(firstCoffee.text, "Alpha Coffee");
  const noMatch = await run({ q: "Zeta", category: "all", inStock: false, limit: 10 });
  assert.equal(noMatch.text, "No matches");
  assert.notEqual(all.text, teaOnly.text);
});

test("the same inputs answer from a changed source value", async () => {
  const { formatted } = formattedDemo();
  const renamed = catalog.map((item) =>
    item.name === "Alpha Tea" ? { ...item, name: "Alpha Herbal Tea" } : item,
  );
  const page = new FakePage(renamed);
  const answer = await generatedFunction(
    formatted,
    page,
  )({
    q: "Alpha",
    category: "tea",
    inStock: true,
    limit: 10,
  });
  assert.equal(answer.text, "Alpha Herbal Tea");
  const stockedOut = catalog.map((item) =>
    item.name === "Alpha Tea" ? { ...item, stock: 0 } : item,
  );
  const empty = await generatedFunction(
    formatted,
    new FakePage(stockedOut),
  )({
    q: "Alpha",
    category: "tea",
    inStock: true,
    limit: 10,
  });
  assert.equal(empty.text, "No matches");
});

test("validation rejects missing, unknown, mistyped and out-of-options inputs before running", async () => {
  const { formatted } = formattedDemo();
  const page = new FakePage(catalog);
  const fn = generatedFunction(formatted, page);
  const valid = { q: "Alpha", category: "all", inStock: false, limit: 10 };
  await assert.rejects(fn({ category: "all", inStock: false, limit: 10 }), /DEMO_INPUT_MISSING.*q/);
  await assert.rejects(fn({ ...valid, extra: 1 }), /DEMO_INPUT_UNKNOWN.*extra/);
  await assert.rejects(fn({ ...valid, q: 42 }), /DEMO_INPUT_TYPE.*q.*string/);
  await assert.rejects(fn({ ...valid, inStock: "yes" }), /DEMO_INPUT_TYPE.*inStock.*boolean/);
  await assert.rejects(fn({ ...valid, limit: "abc" }), /DEMO_INPUT_TYPE.*limit.*number/);
  await assert.rejects(fn({ ...valid, category: "kitchen" }), /DEMO_INPUT_OPTION.*category/);
  assert.equal(page.url, "about:blank", "nothing ran after a validation failure");
  const ok = await fn({ ...valid, limit: "1" });
  assert.equal(ok.text, "Alpha Tea");
  const { __demoFormat } = loadFormatter();
  const shadowed = __demoFormat(
    [{ kind: "fill", selector: "#q", value: "Alpha", field: { name: "toString" } }],
    STARTED_URL,
  );
  await assert.rejects(
    generatedFunction(shadowed, new FakePage(catalog))({}),
    /DEMO_INPUT_MISSING.*"toString"/,
  );
});

test("a saved-ability wrapper calls the named demonstration function with its inputs", async () => {
  const { formatted } = formattedDemo();
  const wrapped = wrapPageScriptCode(formatted.code);
  const fn = new Function(`return (${wrapped});`)();
  const page = new FakePage(catalog);
  const answer = await fn(page, {}, { q: "Beta", category: "tea", inStock: true, limit: 10 });
  assert.equal(answer.text, "No matches");
  const tea = await fn(
    new FakePage(catalog),
    {},
    { q: "Alpha", category: "tea", inStock: true, limit: 10 },
  );
  assert.equal(tea.text, "Alpha Tea");
  assert.match(wrapPageScriptCode("return inputs.q;"), /return inputs\.q;/);
  assert.match(wrapPageScriptCode("return inputs.q;"), /return inputs;/);
  assert.equal(wrapPageScriptCode("async (page) => 1"), "async (page) => 1");
});
