// Fixture checks for the shopping-comparison Boost: realistic Amazon twister markup,
// Flipkart pid-keyed offers, product/variant switching, duplicate reuse and cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const EXAMPLE = fileURLToPath(
  new URL("../../../../examples/patches/shopping-comparison/", import.meta.url),
);
const SCRIPT = readFileSync(`${EXAMPLE}comparison.js`, "utf8");
const CARD = "#graft-shopping-comparison-v1";

const clean = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const wait = async (ms = 5) => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const searchHtml = (items) =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "ItemList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      url: item.url,
      name: item.name,
    })),
  })}</script></head><body>Flipkart search</body></html>`;

const productHtml = ({ name, color, price }) =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Product",
    name,
    ...(color ? { color } : {}),
    offers: {
      "@type": "Offer",
      price: String(price),
      priceCurrency: "INR",
      availability: "https://schema.org/InStock",
    },
  })}</script></head><body>Flipkart product</body></html>`;

const XM5_NAME = "Sony WH-1000XM5 Wireless Noise Cancelling Headphones";
const MX_SEARCH = searchHtml([
  {
    url: "https://www.flipkart.com/p/mx-graphite",
    name: "Logitech MX Master 3S Wireless Performance Mouse",
  },
]);
const PID_SEARCH = searchHtml([
  {
    url: "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB&lid=tracking",
    name: XM5_NAME,
  },
  { url: "/p/xm5?pid=ACCHGBCBNHYFSVFZ&lid=tracking", name: XM5_NAME },
]);

const pidResponder = (url) => {
  const parsed = new URL(url);
  if (parsed.pathname === "/search") {
    if (/WH-1000XM5/i.test(parsed.searchParams.get("q") || "")) return { text: PID_SEARCH };
    if (/MX Master 3S/i.test(parsed.searchParams.get("q") || "")) return { text: MX_SEARCH };
    return { status: 404, text: "" };
  }
  if (parsed.pathname === "/p/xm5") {
    const pid = parsed.searchParams.get("pid");
    if (pid === "ACCHGBCBER76KTUB")
      return { text: productHtml({ name: XM5_NAME, color: "Mid Night Blue", price: 23499 }) };
    if (pid === "ACCHGBCBNHYFSVFZ")
      return { text: productHtml({ name: XM5_NAME, color: "Smoky Pink", price: 25989 }) };
    return { status: 404, text: "" };
  }
  if (parsed.pathname === "/p/mx-graphite")
    return {
      text: productHtml({
        name: "Logitech MX Master 3S Wireless Performance Mouse",
        color: "Graphite",
        price: 7994,
      }),
    };
  return { status: 404, text: "" };
};

const defaultResponder = (url) => {
  const parsed = new URL(url);
  if (parsed.pathname === "/search")
    return /WH-1000XM5/i.test(parsed.searchParams.get("q") || "")
      ? { text: PID_SEARCH }
      : { status: 404, text: "" };
  if (parsed.pathname === "/p/xm5") return pidResponder(parsed.href);
  return { status: 404, text: "" };
};

function amazonTwisterPage({
  title,
  colour = null,
  modelLabel = "WH-1000XM5",
  price = "23,499",
  asin = "B09XS7JWHH",
}) {
  const swatchLabel = colour ? `${modelLabel}, ${colour}` : "";
  const variation = colour
    ? `<div id="inline-twister-row-color_name">
        <div id="inline-twister-dim-title-color_name">Colour: ${swatchLabel}</div>
        <span id="inline-twister-expanded-dimension-text-color_name">${swatchLabel}</span>
        <ul id="inline-twister-expanded-dimension-ul">
          <li class="dimension-value-list-item-square-image inline-twister-swatch a-declarative" data-asin="${asin}" data-initiallyselected="true">
            <span class="a-button a-button-selected a-button-toggle image-swatch-button-with-slots"><img alt="${swatchLabel}"></span>
          </li>
        </ul>
      </div>`
    : "";
  return `<!doctype html><html><body>
    <input id="ASIN" type="hidden" value="${asin}">
    <div id="title_feature_div"><h1 id="productTitle">${title}</h1></div>
    ${variation}
    <div id="corePriceDisplay_desktop_feature_div"><span class="priceToPay"><span class="a-price-whole">${price}</span></span></div>
    <div id="productDescription">Colour: ${colour ? swatchLabel : "as shown"}. Delivery details and sponsored copy.</div>
  </body></html>`;
}

function setText(document, selector, value) {
  if (value === undefined) return;
  const node = document.querySelector(selector);
  if (node) node.textContent = value;
}

function setAttr(node, name, value) {
  if (!node || value === undefined) return;
  node.setAttribute(name, value);
}

function setTwisterSelection(document, location, changes) {
  const { title, colour, modelLabel = "WH-1000XM5", asin, href, price } = changes;
  setText(document, "#productTitle", title);
  setAttr(document.querySelector("#ASIN"), "value", asin);
  setText(document, "#corePriceDisplay_desktop_feature_div .a-price-whole", price);
  const label = colour ? `${modelLabel}, ${colour}` : "";
  const swatch = document.querySelector("li.inline-twister-swatch");
  if (swatch) {
    setAttr(swatch, "data-asin", asin);
    swatch.setAttribute("data-initiallyselected", "true");
    setAttr(swatch.querySelector("img"), "alt", label || undefined);
  }
  setText(
    document,
    "#inline-twister-dim-title-color_name",
    colour ? `Colour: ${label}` : undefined,
  );
  setText(document, "#inline-twister-expanded-dimension-text-color_name", label || undefined);
  if (href !== undefined) location.href = href;
}

function createFakeWindow() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
}

function createFakeGm({ calls, stopHandlers, responder }) {
  return {
    onStop(fn) {
      stopHandlers.push(fn);
    },
    xmlHttpRequest(details) {
      const call = {
        url: details.url,
        abortRequested: false,
        settled: false,
        abort() {
          if (call.abortRequested) return;
          call.abortRequested = true;
          if (!call.settled) {
            call.settled = true;
            details.onabort?.({ status: 0 });
          }
        },
        respond(status, text) {
          if (call.settled) return;
          call.settled = true;
          if (status === 200) details.onload({ status: 200, responseText: text });
          else details.onerror({ status });
        },
      };
      calls.push(call);
      if (responder) {
        setTimeout(() => {
          if (call.settled) return;
          const result = responder(details.url);
          if (result) call.respond(result.status || 200, result.text || "");
        }, 0);
      }
      return call;
    },
  };
}

function observerClass(observers) {
  return class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observing = false;
      observers.push(this);
    }
    observe() {
      this.observing = true;
    }
    disconnect() {
      this.observing = false;
    }
    notify() {
      if (this.observing) this.callback([], this);
    }
  };
}

function createHarness({ html, href, responder }) {
  const { document } = parseHTML(html);
  const window = createFakeWindow();
  const location = { href };
  const calls = [];
  const observers = [];
  const stopHandlers = [];
  const gm = createFakeGm({ calls, stopHandlers, responder });
  const context = vm.createContext({
    document,
    window,
    location,
    GM: gm,
    MutationObserver: observerClass(observers),
    setTimeout,
    clearTimeout,
    URL,
    console,
    Date,
    Intl,
  });
  vm.runInContext(SCRIPT, context, { filename: "comparison.js" });
  return {
    document,
    window,
    location,
    calls,
    observers,
    cards: () => [...document.querySelectorAll(CARD)],
    notify: () => {
      for (const observer of observers) observer.notify();
    },
    stop: () => {
      for (const fn of stopHandlers) fn();
    },
    text: (node) => clean(node.textContent),
    setTwister: (changes) => setTwisterSelection(document, location, changes),
  };
}

const BLACK_TITLE =
  "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Black";
const BLUE_TITLE =
  "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Mid Night Blue";

test("actual Amazon twister markup reads the selected colour and suppresses wrong variants", async () => {
  const black = createHarness({
    html: amazonTwisterPage({ title: BLACK_TITLE, colour: "Black", asin: "B09XS7JWHH" }),
    href: "https://www.amazon.in/dp/B09XS7JWHH?th=1",
    responder: defaultResponder,
  });
  await wait();
  const blackCard = black.cards()[0];
  assert.equal(black.cards().length, 1);
  assert.equal(blackCard.getAttribute("data-state"), "mismatch");
  const blackText = black.text(blackCard);
  assert.match(blackText, /No matching Flipkart variant/);
  assert.match(blackText, /Selected Black/);
  assert.match(blackText, /Mid Night Blue/);
  assert.doesNotMatch(blackText, /Selected WH-|WH-;|₹|23,499/);
  assert.equal(blackCard.querySelector("a"), null);
  black.stop();

  const blue = createHarness({
    html: amazonTwisterPage({ title: BLUE_TITLE, colour: "Mid Night Blue", asin: "B0BZP2H373" }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: defaultResponder,
  });
  await wait();
  const blueCard = blue.cards()[0];
  assert.equal(blueCard.getAttribute("data-state"), "matched");
  const blueText = blue.text(blueCard);
  assert.match(blueText, /Flipkart ₹23,499/);
  assert.match(blueText, /Mid Night Blue/);
  assert.match(blueText, /variant matched/);
  assert.equal(
    blueCard.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB",
  );
  blue.stop();
});

test("Flipkart pid-keyed offers stay distinct and a variant switch re-keys", async () => {
  const harness = createHarness({
    html: amazonTwisterPage({ title: BLUE_TITLE, colour: "Mid Night Blue", asin: "B0BZP2H373" }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: pidResponder,
  });
  await wait();
  const blueCard = harness.cards()[0];
  assert.equal(blueCard.getAttribute("data-state"), "matched");
  assert.equal(
    blueCard.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB",
  );

  harness.setTwister({
    title: BLACK_TITLE,
    colour: "Black",
    asin: "B09XS7JWHH",
    href: "https://www.amazon.in/dp/B09XS7JWHH?th=1",
  });
  harness.window.dispatchEvent({ type: "urlchange" });
  await wait();
  assert.equal(harness.cards().length, 1);
  const blackCard = harness.cards()[0];
  assert.equal(blackCard.getAttribute("data-state"), "mismatch");
  assert.match(
    harness.text(blackCard),
    /Selected Black; Flipkart offers Mid Night Blue, Smoky Pink/,
  );
  assert.doesNotMatch(harness.text(blackCard), /₹|23,499/);
  assert.equal(blackCard.querySelector("a"), null);
  harness.stop();
});

test("product switch to another model re-keys the reading and reuses one card", async () => {
  const harness = createHarness({
    html: amazonTwisterPage({ title: BLUE_TITLE, colour: "Mid Night Blue", asin: "B0BZP2H373" }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: pidResponder,
  });
  await wait();
  harness.setTwister({
    title: "Logitech MX Master 3S Wireless Performance Mouse - Graphite",
    colour: "Graphite",
    modelLabel: "MX Master 3S",
    asin: "B0B11LJ69K",
    href: "https://www.amazon.in/dp/B0B11LJ69K?th=1",
    price: "7,994",
  });
  harness.window.dispatchEvent({ type: "urlchange" });
  await wait();
  assert.equal(harness.cards().length, 1);
  const card = harness.cards()[0];
  assert.equal(card.getAttribute("data-state"), "matched");
  assert.match(harness.text(card), /Flipkart ₹7,994/);
  assert.match(harness.text(card), /Graphite/);
  assert.equal(
    card.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/mx-graphite",
  );

  const requestCount = harness.calls.length;
  harness.document.body.appendChild(card.cloneNode(true));
  assert.equal(harness.cards().length, 2);
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0], card);

  card.remove();
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.calls.length, requestCount, "same-key remount reuses the result");
  harness.stop();
});

test("stop removes the card, observers and listeners, and a reload mounts once", async () => {
  const harness = createHarness({
    html: amazonTwisterPage({ title: BLUE_TITLE, colour: "Mid Night Blue", asin: "B0BZP2H373" }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: defaultResponder,
  });
  await wait();
  const requestCount = harness.calls.length;
  harness.stop();
  assert.equal(harness.cards().length, 0);
  for (const observer of harness.observers) assert.equal(observer.observing, false);
  harness.window.dispatchEvent({ type: "popstate" });
  harness.window.dispatchEvent({ type: "urlchange" });
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 0);
  assert.equal(harness.calls.length, requestCount);

  const reloaded = createHarness({
    html: amazonTwisterPage({ title: BLUE_TITLE, colour: "Mid Night Blue", asin: "B0BZP2H373" }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: defaultResponder,
  });
  await wait();
  assert.equal(reloaded.cards().length, 1);
  assert.equal(reloaded.cards()[0].getAttribute("data-state"), "matched");
  reloaded.stop();
});
