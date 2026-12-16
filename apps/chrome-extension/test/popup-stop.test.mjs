// The toolbar popup lists controlled tabs and its one-click Stop sends graft.popup.stop, then
// refreshes the list with no heavy in-page UI.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const dist = new URL("../native-dist/", import.meta.url);

test("the built popup has a controlled-tabs Stop list and no in-page chrome", async () => {
  const html = await readFile(new URL("popup.html", dist), "utf8");
  const css = await readFile(new URL("popup.css", dist), "utf8");
  const js = await readFile(new URL("popup.js", dist), "utf8");
  const worker = await readFile(new URL("service-worker.js", dist), "utf8");
  assert.match(html, /id="controlled-list"/);
  assert.match(html, /Under agent control/);
  assert.match(css, /\.controlled-row/);
  assert.match(css, /\.controlled-row \.stop/);
  assert.match(js, /graft\.popup\.stop/);
  assert.match(worker, /graft\.popup\.stop/);
});

function fakeElement(tag = "div") {
  return {
    tag,
    children: [],
    hidden: false,
    disabled: false,
    textContent: "",
    className: "",
    title: "",
    type: "",
    attrs: {},
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    addEventListener(name, fn) {
      if (name === "click") this.handler = fn;
    },
  };
}

function statusReply(controlled) {
  return {
    connected: true,
    tabs: 2,
    approvalsUrl: "http://127.0.0.1:9/approvals#token=t",
    controlled,
  };
}

function popupElements() {
  return {
    "#status": fakeElement("p"),
    "#approvals": fakeElement("button"),
    "#controlled": fakeElement("section"),
    "#controlled-list": fakeElement("ul"),
    "#notice": fakeElement("p"),
  };
}

async function runPopup(elements, sent) {
  let statusCalls = 0;
  const controlled = [{ tabId: 7, title: "Checkout", url: "https://shop.test/checkout" }];
  const chrome = {
    runtime: {
      sendMessage(message) {
        sent.push(message);
        if (message.kind === "graft.popup.stop") return Promise.resolve({ ok: true });
        statusCalls += 1;
        return Promise.resolve(statusReply(statusCalls === 1 ? controlled : []));
      },
    },
    tabs: { create: async () => ({}) },
  };
  const document = {
    querySelector: (selector) => elements[selector] ?? null,
    createElement: (tag) => fakeElement(tag),
  };
  const context = vm.createContext({
    chrome,
    document,
    URL,
    Promise,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(await readFile(new URL("popup.js", dist), "utf8"), context);
  await new Promise((done) => setTimeout(done, 20));
}

test("clicking Stop sends graft.popup.stop and refreshes controlled tabs", async () => {
  const elements = popupElements();
  const sent = [];
  await runPopup(elements, sent);
  assert.equal(elements["#status"].textContent, "Connected · 2 tabs");
  assert.equal(elements["#controlled"].hidden, false);
  const row = elements["#controlled-list"].children[0];
  assert.equal(row.className, "controlled-row");
  const stop = row.children.find((node) => node.tag === "button");
  assert.equal(stop.textContent, "Stop");
  stop.handler();
  await new Promise((done) => setTimeout(done, 20));
  const message = sent.find((item) => item.kind === "graft.popup.stop");
  assert.equal(message.kind, "graft.popup.stop");
  assert.equal(message.tabId, 7);
  assert.equal(elements["#controlled"].hidden, true);
  assert.match(elements["#notice"].textContent, /Stopped control on Checkout/);
});
