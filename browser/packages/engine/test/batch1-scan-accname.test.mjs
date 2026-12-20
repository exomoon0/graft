// The scan reads a control the way a person does: aria-labelledby and aria-owns names, text drawn
// by CSS ::before/::after, and zero-area boxes clipped inside overflow:hidden parents left out.
// Graft's own full-viewport fixed layers are not page content and are not read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const built = [
  readFileSync(new URL("../dist/observe/scan.js", import.meta.url), "utf8"),
  readFileSync(new URL("../dist/observe/root-text-cache.js", import.meta.url), "utf8"),
].join("\n");

function source(name) {
  const start = built.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is in the built module`);
  let depth = 0;
  let seen = false;
  for (let index = start; index < built.length; index++) {
    if (built[index] === "{") {
      depth++;
      seen = true;
    } else if (built[index] === "}") {
      depth--;
      if (seen && depth === 0) return built.slice(start, index + 1);
    }
  }
  throw new Error(`${name} has no body`);
}

class Element {
  constructor(options = {}) {
    this.tagName = (options.tag || "div").toUpperCase();
    this.attrs = options.attrs ?? {};
    this.text = options.text ?? "";
    this.parent = options.parent ?? null;
    this.children = options.children ?? [];
    const box = { left: 0, top: 0, width: 100, height: 20, ...(options.box ?? {}) };
    this.box = { ...box, right: box.left + box.width, bottom: box.top + box.height };
    this.style = options.style ?? {};
    this.doc = options.doc ?? null;
  }
  get parentElement() {
    return this.parent;
  }
  get textContent() {
    return this.text;
  }
  get innerText() {
    return this.text;
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  getElementById(id) {
    return this.doc?.get(id) ?? null;
  }
  get ownerDocument() {
    return {
      getElementById: (id) => this.doc?.get(id) ?? null,
      defaultView: null,
    };
  }
  getBoundingClientRect() {
    return this.box;
  }
  closest(selector) {
    if (selector === "script,style,noscript") return null;
    for (let node = this; node; node = node.parent) if (node.tagName === "STYLE") return node;
    return null;
  }
}

function run(names) {
  const context = {
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: (element, pseudo) => ({
      content: pseudo ? (element.pseudo?.[pseudo] ?? "none") : "none",
      overflow: element.style.overflow ?? "visible",
      overflowX: element.style.overflowX ?? element.style.overflow ?? "visible",
      overflowY: element.style.overflowY ?? element.style.overflow ?? "visible",
    }),
    Symbol,
  };
  vm.createContext(context);
  vm.runInContext(names.map(source).join("\n"), context);
  return context;
}

const scan = run([
  "accessibleName",
  "pseudoText",
  "ownsText",
  "rootOwnText",
  "rootInnerText",
  "rootTextContent",
  "ownOverlayHost",
  "ownMarked",
  "clippedAway",
]);

test("aria-labelledby names the control from the element it points at", () => {
  const labelled = new Element({ text: "Email address" });
  const doc = new Map([["lbl", labelled]]);
  const input = new Element({ attrs: { "aria-labelledby": "lbl" }, doc });
  assert.equal(scan.accessibleName(input), "Email address");
});

test("aria-owns adds text from elsewhere in the document", () => {
  const owned = new Element({ text: "3 new messages" });
  const doc = new Map([["badge", owned]]);
  const button = new Element({ attrs: { "aria-owns": "badge" }, doc, text: "Inbox" });
  assert.equal(scan.accessibleName(button), "Inbox 3 new messages");
});

test("CSS ::before and ::after text is part of the name", () => {
  const icon = new Element({ text: "" });
  icon.pseudo = { "::before": '"★"', "::after": '" 4.8"' };
  assert.equal(scan.pseudoText(icon), "★ 4.8");
  assert.equal(scan.accessibleName(icon), "★ 4.8");
});

test("a zero-area box clipped by overflow:hidden is not read as visible", () => {
  const clip = new Element({
    style: { overflow: "hidden" },
    box: { left: 0, top: 0, width: 100, height: 40 },
  });
  const hidden = new Element({ parent: clip, box: { left: 0, top: 200, width: 0, height: 0 } });
  assert.equal(scan.clippedAway(hidden), true);
  const inside = new Element({ parent: clip, box: { left: 10, top: 10, width: 0, height: 0 } });
  assert.equal(scan.clippedAway(inside), false);
  const open = new Element({ parent: new Element({ style: { overflow: "visible" } }) });
  const zero = new Element({ parent: open, box: { left: 0, top: 0, width: 0, height: 0 } });
  assert.equal(scan.clippedAway(zero), false);
});

test("an engine-painted full-viewport fixed layer is not page content", () => {
  const layer = new Element({
    style: { position: "fixed", pointerEvents: "none", zIndex: "2147483647" },
  });
  assert.equal(scan.ownOverlayHost(layer), true);
  const ordinary = new Element({
    style: { position: "fixed", pointerEvents: "auto", zIndex: "10" },
  });
  assert.equal(scan.ownOverlayHost(ordinary), false);
  const marked = new Element();
  marked[Symbol.for("graft.own.node")] = "labels";
  assert.equal(scan.ownMarked(marked), true);
});
