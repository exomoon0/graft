// Graft's own shadow-DOM ask card/control banner is Graft UI, not a foreign unnamed div or page
// dialog. Hit-testing must name it clearly (so page input is never silently obstructed), while
// Graft's pointer-transparent cursor/label layers are looked through to the page underneath.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const built = readFileSync(
  new URL("../dist/native-browser-input-page.js", import.meta.url),
  "utf8",
);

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

class FakeElement {
  constructor(tag, options = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = options.attrs ?? {};
    this.children = options.children ?? [];
    this.parent = options.parent ?? null;
    this.text = options.text ?? "";
    const box = options.box ?? { left: 10, top: 10, width: 100, height: 30 };
    this.box = { ...box, right: box.left + box.width, bottom: box.top + box.height };
    this.style = options.style ?? {};
    this.shadowRoot = null;
    this.tabIndex = options.tabIndex ?? -1;
    this.isConnected = true;
  }
  get parentElement() {
    return this.parent;
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  hasAttribute(name) {
    return this.attrs[name] !== undefined;
  }
  get textContent() {
    return this.text;
  }
  get innerText() {
    return this.text;
  }
  getBoundingClientRect() {
    return this.box;
  }
  contains(other) {
    for (let node = other; node; node = node.parent) if (node === this) return true;
    return false;
  }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (node.matches(selector)) return node;
    return null;
  }
  matches(selector) {
    const parts = selector.split(",").map((part) => part.trim());
    const tag = this.tagName.toLowerCase();
    return parts.some((part) => {
      if (part === tag) return true;
      if (part === "dialog") return tag === "dialog";
      if (part.startsWith("[role=")) {
        const role = part.slice(7, -2);
        return this.attrs.role === role;
      }
      if (part === "a[href]") return tag === "a" && this.attrs.href !== undefined;
      if (part === "button") return tag === "button";
      const attribute = /^([a-z]*)\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/.exec(part);
      if (attribute) {
        const wantedTag = attribute[1] || "";
        if (wantedTag && tag !== wantedTag) return false;
        if (attribute[3] === undefined) return this.attrs[attribute[2]] !== undefined;
        return String(this.attrs[attribute[2]] ?? "") === attribute[3];
      }
      return false;
    });
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  getRootNode() {
    return this.root ?? { elementFromPoint: () => null };
  }
  scrollIntoView() {}
  click() {
    this.clicked = true;
  }
}

function run(names) {
  const context = {
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: () => ({ visibility: "visible" }),
    ShadowRoot: class ShadowRoot {},
  };
  vm.createContext(context);
  vm.runInContext(names.map(source).join("\n"), context);
  return context;
}

function withPoint(element, at, list) {
  element.root = {
    elementFromPoint: () => at,
    ...(list ? { elementsFromPoint: () => list } : {}),
  };
  element.ownerDocument = {
    elementFromPoint: () => at,
    ...(list ? { elementsFromPoint: () => list } : {}),
  };
  return element;
}

const askHost = () =>
  new FakeElement("div", {
    attrs: { "data-v-7f3a2c1e": "ask" },
    style: { position: "fixed", pointerEvents: "none", zIndex: "2147483647" },
    box: { left: 0, top: 0, width: 1000, height: 800 },
  });

const controlHost = () =>
  new FakeElement("div", {
    attrs: { "data-v-7f3a2c1e": "control" },
    style: { position: "fixed", left: "50%", bottom: "24px", zIndex: "2147483647" },
  });

const cursorHost = () =>
  new FakeElement("div", {
    style: {
      position: "fixed",
      inset: "0",
      zIndex: "2147483647",
      pointerEvents: "none",
      contain: "strict",
    },
    box: { left: 0, top: 0, width: 1000, height: 800 },
  });

test("coveringElement names Graft's own ask card, never an unnamed invisible div", () => {
  const ask = askHost();
  const target = withPoint(new FakeElement("input"), ask);
  const { coveringElement } = run(["coveringElement"]);
  const cover = coveringElement.call(target);
  assert.match(cover, /Graft's own hand-off ask card/);
  assert.match(cover, /not a page dialog/);
  assert.match(cover, /answer or skip/);
  assert.doesNotMatch(cover, /unnamed/);
});

test("hitPoint reports the ask card as clear actionable guidance instead of a hit", () => {
  const ask = askHost();
  const target = withPoint(new FakeElement("button"), ask);
  const { hitPoint } = run(["hitPoint"]);
  const point = hitPoint.call(target);
  assert.equal(point.hit, false);
  assert.match(point.blockedBy, /Graft's own hand-off ask card/);
  assert.match(point.blockedBy, /page input cannot reach through it/);
});

test("framePoint names the ask card as a covered reason, not a foreign dialog", () => {
  const ask = askHost();
  const target = withPoint(new FakeElement("button"), ask);
  const { framePoint } = run(["framePoint"]);
  const point = framePoint.call(target);
  assert.equal(point.reason, "covered");
  assert.match(point.blockedBy, /Graft's own hand-off ask card/);
});

test("Graft's control banner is named as Graft UI too", () => {
  const control = controlHost();
  const target = withPoint(new FakeElement("button"), control);
  const { coveringElement, hitPoint } = run(["coveringElement", "hitPoint"]);
  assert.match(coveringElement.call(target), /Graft's own control banner/);
  assert.equal(hitPoint.call(target).hit, false);
  assert.match(hitPoint.call(target).blockedBy, /Graft's own control banner/);
});

test("pointer-transparent cursor/label layers are looked through to the page target", () => {
  const cursor = cursorHost();
  const target = new FakeElement("button", {
    box: { left: 10, top: 10, width: 100, height: 30 },
  });
  withPoint(target, cursor, [cursor, target]);
  const { hitPoint, framePoint, coveringElement } = run([
    "hitPoint",
    "framePoint",
    "coveringElement",
  ]);
  const point = hitPoint.call(target);
  assert.equal(point.hit, true);
  assert.equal(point.blockedBy, undefined);
  const frame = framePoint.call(target);
  assert.equal(frame.reason, undefined);
  assert.equal(frame.x, 60);
  assert.doesNotMatch(coveringElement.call(target), /Graft's own/);
});
