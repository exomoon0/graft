// A text-selector click on a Radix/HeadlessUI trigger: the text span sits inside an interactive
// trigger. A real pointer click on the trigger fires pointerdown/mousedown/pointerup/mouseup/click
// (Radix opens on pointerdown), so hitPoint must not fall back to DOM activation (.click() only)
// when the hit element is that clickable ancestor. A pointer-events:none control inside a plain
// wrapper still uses DOM activation.
import assert from "node:assert/strict";
import test from "node:test";
import { hitPoint } from "../dist/native-browser-input-page.js";

globalThis.innerWidth = 1000;
globalThis.innerHeight = 800;
globalThis.ShadowRoot = class ShadowRoot {};

class FakeEl {
  constructor({ attrs = {}, text = "", rect, parent = null, tagName = "DIV", tabIndex = -1 }) {
    this._attrs = attrs;
    this._text = text;
    this._rect = rect ?? { left: 0, top: 0, width: 200, height: 32, right: 200, bottom: 32 };
    this.parentElement = parent;
    this.parentNode = parent;
    this.tagName = tagName;
    this.tabIndex = tabIndex;
    this.innerText = text;
    this.textContent = text;
    this.children = [];
  }
  getAttribute(name) {
    return this._attrs[name] ?? null;
  }
  hasAttribute(name) {
    return name in this._attrs;
  }
  matches(selector) {
    return selector.split(",").some((part) => this._matches(part.trim()));
  }
  _matches(part) {
    if (part === "button") return this.tagName.toLowerCase() === "button";
    if (part === "a[href]") return this.tagName.toLowerCase() === "a" && "href" in this._attrs;
    if (part.startsWith("[role=")) {
      const role = part.slice(6, -1);
      return this._attrs.role === role;
    }
    const attribute = /^\[([\w-]+)\]$/.exec(part);
    if (attribute) return attribute[1] in this._attrs;
    return false;
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  getBoundingClientRect() {
    return this._rect;
  }
  contains(other) {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentElement;
    }
    return false;
  }
  querySelectorAll() {
    return [];
  }
  getRootNode() {
    return this;
  }
}

function withRoot(element, at) {
  const root = { elementFromPoint: () => at };
  element.getRootNode = () => root;
  return element;
}

test("a text span inside a Radix combobox trigger gets a real pointer click, not DOM activation", () => {
  const trigger = new FakeEl({
    attrs: { role: "combobox", "aria-haspopup": "listbox", tabindex: "0" },
    rect: { left: 0, top: 0, width: 200, height: 32, right: 200, bottom: 32 },
    tagName: "DIV",
    tabIndex: 0,
  });
  const span = new FakeEl({
    parent: trigger,
    text: "Create API Key",
    rect: { left: 20, top: 8, width: 120, height: 16, right: 140, bottom: 24 },
    tagName: "SPAN",
  });
  trigger.children.push(span);
  withRoot(trigger, trigger);
  withRoot(span, trigger);
  const point = hitPoint.call(span);
  assert.equal(point.hit, true);
  assert.notEqual(point.activate, true, "real pointer sequence, not DOM .click()");
  assert.equal(point.x, 100);
  assert.equal(point.y, 16);
});

test("a role-bearing text element whose point hits its clickable ancestor still uses a real press", () => {
  const trigger = new FakeEl({
    attrs: { role: "combobox", "aria-haspopup": "listbox" },
    rect: { left: 0, top: 0, width: 200, height: 32, right: 200, bottom: 32 },
    tagName: "DIV",
  });
  const span = new FakeEl({
    parent: trigger,
    attrs: { role: "presentation" },
    text: "Create API Key",
    rect: { left: 20, top: 8, width: 120, height: 16, right: 140, bottom: 24 },
    tagName: "SPAN",
  });
  trigger.children.push(span);
  withRoot(trigger, trigger);
  withRoot(span, trigger);
  const point = hitPoint.call(span);
  assert.equal(point.hit, true);
  assert.notEqual(point.activate, true, "ancestor trigger gets the real pointer sequence");
});

test("a pointer-events:none checkbox in a plain wrapper still uses DOM activation", () => {
  const dialog = new FakeEl({
    attrs: { role: "dialog", "aria-label": "Modal" },
    rect: { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 },
    tagName: "DIV",
  });
  const wrapper = new FakeEl({
    parent: dialog,
    rect: { left: 10, top: 10, width: 40, height: 20, right: 50, bottom: 30 },
    tagName: "DIV",
  });
  const input = new FakeEl({
    parent: wrapper,
    attrs: { type: "checkbox" },
    rect: { left: 12, top: 12, width: 16, height: 16, right: 28, bottom: 28 },
    tagName: "INPUT",
    tabIndex: 0,
  });
  wrapper.children.push(input);
  withRoot(input, dialog);
  const point = hitPoint.call(input);
  assert.equal(point.hit, true);
  assert.equal(point.activate, true);
});
