// page.find / CSS lookup pierce open shadow roots: web-component text and elements
// (a host's shadow button) are discovered like light-DOM content. Pure-node fake DOM
// objects in a vm realm — no browser, no jsdom.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const { browserSurfaceApi } = await import(
  pathToFileURL(path.join(dist, "code-api-surface.js")).href
);

function element(tagName, { id = "", className = "", text, shadowRoot = null } = {}) {
  const el = {
    nodeType: 1,
    tagName,
    id,
    className,
    childNodes: [],
    parentElement: null,
    shadowRoot,
    getAttribute: () => null,
    closest(selector) {
      const wanted = selector.split(",").map((part) => part.trim().toLowerCase());
      let node = el;
      while (node) {
        if (wanted.includes(String(node.tagName).toLowerCase())) return node;
        node = node.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const found = [];
      const walk = (node) => {
        for (const child of node.childNodes ?? []) {
          if (child.nodeType !== 1) continue;
          if (selector === "*" || child.tagName.toLowerCase() === selector.toLowerCase())
            found.push(child);
          walk(child);
        }
      };
      walk(el);
      return found;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    getBoundingClientRect: () => ({ x: 1, y: 2, width: 10, height: 5 }),
  };
  if (text !== undefined) appendText(el, text);
  return el;
}

function appendText(parent, value) {
  const node = { nodeType: 3, textContent: value, parentElement: parent };
  parent.childNodes.push(node);
  return node;
}

function append(parent, child) {
  child.parentElement = parent;
  parent.childNodes.push(child);
  return child;
}

function textNodesUnder(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType === 3) out.push(child);
      else walk(child);
    }
  };
  walk(root);
  return out;
}

function fakeDocument() {
  const shadowButton = element("BUTTON", { id: "shadow-btn", text: "Shadow Button" });
  const shadowRoot = {
    host: null,
    childNodes: [shadowButton],
    querySelectorAll(selector) {
      return selector === "*" ? [shadowButton] : [];
    },
    querySelector(selector) {
      return selector === "#shadow-btn" ? shadowButton : null;
    },
  };
  shadowButton.parentElement = null;
  const host = element("DIV", { id: "shadow-host", shadowRoot });
  shadowRoot.host = host;
  const mainSpan = element("SPAN", { text: "Hello world" });
  const script = element("SCRIPT", { text: "Shadow Button in a script" });
  const body = element("BODY");
  append(body, host);
  append(body, mainSpan);
  append(body, script);
  const document = {
    body,
    documentElement: body,
    createTreeWalker(root) {
      const nodes = textNodesUnder(root === body ? body : root);
      let index = 0;
      return { nextNode: () => nodes[index++] ?? null };
    },
    querySelector(selector) {
      return body.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
  };
  return { document, shadowButton, host };
}

function realm(document) {
  const context = vm.createContext({
    document,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1 },
    window: {},
    console,
  });
  vm.runInContext(browserSurfaceApi, context);
  return context;
}

test("page.find pierces open shadow roots and flags shadow hits", () => {
  const { document } = fakeDocument();
  const context = realm(document);
  const found = context.__findIn("shadow button", {});
  assert.equal(found.count, 1, "script text stays excluded, shadow text is found");
  assert.equal(found.matches[0].text, "Shadow Button");
  assert.equal(found.matches[0].id, "shadow-btn");
  assert.equal(found.matches[0].shadow, true);
  const light = context.__findIn("hello world", {});
  assert.equal(light.count, 1);
  assert.equal(light.matches[0].shadow, undefined, "light-DOM hits carry no shadow flag");
});

test("serialized page.styles pierces open shadow roots (self-contained expression)", () => {
  const { document } = fakeDocument();
  const context = realm(document);
  // Exactly how the engine sends it: the function's own source, alone in a fresh realm.
  const source = context.__stylesOf.toString();
  assert.ok(!source.includes("__deepQuery"), "no sibling helper leaked into the serialized fn");
  const isolated = vm.createContext({
    document,
    getComputedStyle: () => ({ getPropertyValue: () => "inline" }),
    console,
  });
  const stylesOf = vm.runInContext(`(${source})`, isolated);
  const found = stylesOf("#shadow-btn", ["display"]);
  assert.equal(found.tag, "button");
  assert.equal(found.styles.display, "inline");
  assert.match(found.selector, /shadow-btn/);
  assert.equal(
    JSON.stringify(stylesOf("#nope", ["display"])),
    JSON.stringify({ error: "nothing matches #nope" }),
  );
});
