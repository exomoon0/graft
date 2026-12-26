// The shopping-comparison example Boost: exact variant matching (Black vs Flipkart Mid Night
// Blue), stale response guards, idempotent card reuse and GM.onStop cleanup. Runs the real
// example script in linkedom with fake GM responses; no browser or network is touched.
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
const CSS = readFileSync(`${EXAMPLE}comparison.css`, "utf8");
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

const productHtml = ({ name, color, price, availability = "InStock" }) =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Product",
    name,
    ...(color ? { color } : {}),
    offers: {
      "@type": "Offer",
      price: String(price),
      priceCurrency: "INR",
      availability: `https://schema.org/${availability}`,
    },
  })}</script></head><body>Flipkart product</body></html>`;

const SONY_SEARCH = searchHtml([
  {
    url: "https://www.flipkart.com/p/xm5-blue",
    name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
  },
  {
    url: "https://www.flipkart.com/p/xm5-pink",
    name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
  },
  {
    url: "https://www.flipkart.com/p/xm5-case",
    name: "Sony WH-1000XM5 Carry Case",
  },
  {
    url: "https://www.flipkart.com/p/other",
    name: "Sony WH-1000XM4 Wireless Headphones",
  },
]);

const LOGITECH_SEARCH = searchHtml([
  {
    url: "https://www.flipkart.com/p/mx-graphite",
    name: "Logitech MX Master 3S Wireless Performance Mouse",
  },
]);

const PRODUCTS = {
  "/p/xm5-blue": productHtml({
    name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
    color: "Mid Night Blue",
    price: 23499,
  }),
  "/p/xm5-pink": productHtml({
    name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
    color: "Smoky Pink",
    price: 25989,
    availability: "OutOfStock",
  }),
  "/p/mx-graphite": productHtml({
    name: "Logitech MX Master 3S Wireless Performance Mouse",
    color: "Graphite",
    price: 7994,
  }),
};

function siteResponder(overrides = {}) {
  return (url) => {
    const parsed = new URL(url);
    if (overrides[parsed.pathname]) return overrides[parsed.pathname];
    if (parsed.pathname === "/search") {
      const query = parsed.searchParams.get("q") || "";
      if (/WH-1000XM5/i.test(query)) return { text: SONY_SEARCH };
      if (/MX Master 3S/i.test(query)) return { text: LOGITECH_SEARCH };
      return { status: 404, text: "" };
    }
    if (PRODUCTS[parsed.pathname]) return { text: PRODUCTS[parsed.pathname] };
    return { status: 404, text: "" };
  };
}

function amazonPage({ title, colour, price = "23,499", asin = "B09XS7JWHH", swatch = true }) {
  const variation =
    colour && swatch
      ? `<ul id="variation_color_name"><li class="inline-twister-swatch selected" aria-checked="true"><img alt="${colour}"><span>${colour}</span></li></ul>`
      : "";
  return `<!doctype html><html><body>
    <input id="ASIN" type="hidden" value="${asin}">
    <div id="title_feature_div"><h1 id="productTitle">${title}</h1></div>
    ${variation}
    <div id="corePriceDisplay_desktop_feature_div"><span class="priceToPay"><span class="a-price-whole">${price}</span></span></div>
  </body></html>`;
}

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

function setTwisterSelection(
  document,
  location,
  { title, colour, modelLabel = "WH-1000XM5", asin, href, price },
) {
  if (title !== undefined) document.querySelector("#productTitle").textContent = title;
  if (asin !== undefined) document.querySelector("#ASIN").setAttribute("value", asin);
  if (price !== undefined)
    document.querySelector("#corePriceDisplay_desktop_feature_div .a-price-whole").textContent =
      price;
  const label = colour ? `${modelLabel}, ${colour}` : "";
  const swatch = document.querySelector("li.inline-twister-swatch");
  if (swatch) {
    if (asin !== undefined) swatch.setAttribute("data-asin", asin);
    swatch.setAttribute("data-initiallyselected", "true");
    const img = swatch.querySelector("img");
    if (img && colour) img.setAttribute("alt", label);
  }
  const titleNode = document.querySelector("#inline-twister-dim-title-color_name");
  if (titleNode && colour) titleNode.textContent = `Colour: ${label}`;
  const expanded = document.querySelector("#inline-twister-expanded-dimension-text-color_name");
  if (expanded && colour) expanded.textContent = label;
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

function createFakeGm({ calls, stopHandlers, responder, honorAbort }) {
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
          if (honorAbort && !call.settled) {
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

function setPage(document, location, changes) {
  const { title, colour, price, asin, href, swatch = true } = changes;
  if (title !== undefined) document.querySelector("#productTitle").textContent = title;
  if (asin !== undefined) document.querySelector("#ASIN").setAttribute("value", asin);
  if (price !== undefined) {
    document.querySelector("#corePriceDisplay_desktop_feature_div .a-price-whole").textContent =
      price;
  }
  if (colour !== undefined) {
    const old = document.querySelector("#variation_color_name");
    if (colour && swatch) {
      const replacement = document.createElement("ul");
      replacement.setAttribute("id", "variation_color_name");
      const li = document.createElement("li");
      li.setAttribute("class", "inline-twister-swatch selected");
      li.setAttribute("aria-checked", "true");
      const img = document.createElement("img");
      img.setAttribute("alt", colour);
      const span = document.createElement("span");
      span.textContent = colour;
      li.appendChild(img);
      li.appendChild(span);
      replacement.appendChild(li);
      if (old) old.parentNode.replaceChild(replacement, old);
      else document.body.appendChild(replacement);
    } else if (old) {
      old.remove();
    }
  }
  if (href !== undefined) location.href = href;
}

function createHarness({ html, href, responder, honorAbort = true }) {
  const { document } = parseHTML(html);
  const window = createFakeWindow();
  const location = { href };
  const calls = [];
  const observers = [];
  const stopHandlers = [];
  const gm = createFakeGm({ calls, stopHandlers, responder, honorAbort });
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
    cardText: () => clean(document.querySelector(CARD)?.textContent),
    notify: () => {
      for (const observer of observers) observer.notify();
    },
    stop: () => {
      for (const fn of stopHandlers) fn();
    },
    setPage: (changes) => setPage(document, location, changes),
    text: (node) => clean(node.textContent),
  };
}

test("variant matcher normalises aliases and fails closed on missing or different colour", () => {
  const context = vm.createContext({ console, URL });
  vm.runInContext(SCRIPT, context, { filename: "comparison.js" });
  const api = context.__graftShoppingComparison;
  const model = { token: "WH1000XM5", match: /\bWH-?1000XM5\b/i, query: "Sony WH-1000XM5" };

  assert.equal(api.normalizeColour("Mid Night Blue"), "midnight blue");
  assert.equal(api.normalizeColour("Midnight Blue"), "midnight blue");
  assert.equal(api.normalizeColour("Midnight Black"), "black");
  assert.equal(api.normalizeColour("Black"), "black");
  assert.equal(api.normalizeColour("Pale Grey"), "pale gray");
  assert.equal(api.normalizeColour(""), "");
  assert.equal(api.cleanColourCandidate("Colour: WH-1000XM5, Black"), "Black");
  assert.equal(api.cleanColourCandidate("WH-1000XM5, Mid Night Blue"), "Mid Night Blue");
  assert.equal(api.cleanColourCandidate("WH-1000XM5, Silver"), "Silver");
  assert.equal(api.cleanColourCandidate("WH-"), null);
  assert.equal(api.cleanColourCandidate("no colour word here"), null);
  assert.equal(
    api.parseFlipkartUrl("/p/xm5?pid=ACCHGBCBER76KTUB").href,
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB",
  );
  assert.equal(api.parseFlipkartUrl("https://example.test/p/xm5"), null);
  const links = [
    ...api.candidateLinks(
      searchHtml([
        {
          url: "/p/xm5?pid=ACCHGBCBER76KTUB&lid=tracking",
          name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
        },
        {
          url: "https://www.flipkart.com/p/xm5?pid=ACCHGBCBNHYFSVFZ&lid=tracking",
          name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
        },
      ]),
      model,
    ),
  ];
  assert.deepEqual(links, [
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB",
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBNHYFSVFZ",
  ]);

  assert.equal(
    api.variantMatch({ model, colour: "Black" }, { colour: "Mid Night Blue" }).reason,
    "mismatch",
  );
  assert.equal(api.variantMatch({ model, colour: "Black" }, { colour: "Midnight Black" }).ok, true);
  assert.equal(
    api.variantMatch({ model, colour: "Mid Night Blue" }, { colour: "Midnight Blue" }).ok,
    true,
  );
  assert.equal(api.variantMatch({ model, colour: "" }, { colour: "Black" }).reason, "unverified");
  assert.equal(
    api.variantMatch({ model, colour: "Black" }, { colour: undefined }).reason,
    "unverified",
  );

  const wrong = api.selectExactOffer({ model, colour: "Black" }, [
    { value: 23499, colour: "Mid Night Blue", link: "https://www.flipkart.com/p/xm5-blue" },
  ]);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, "mismatch");
  assert.match(wrong.message, /No matching Flipkart variant/);
  assert.match(wrong.message, /Selected Black/);
  assert.match(wrong.message, /Mid Night Blue/);
  assert.equal(wrong.offer, undefined, "a mismatched offer never carries a price or link");
  assert.equal(JSON.stringify(wrong).includes("23499"), false);

  const exact = api.selectExactOffer({ model, colour: "Mid Night Blue" }, [
    { value: 23499, colour: "Mid Night Blue", link: "https://www.flipkart.com/p/xm5-blue" },
    { value: 21999, colour: "Smoky Pink", link: "https://www.flipkart.com/p/xm5-pink" },
  ]);
  assert.equal(exact.ok, true);
  assert.equal(exact.offer.value, 23499, "the exact colour wins over a cheaper wrong colour");

  const missing = api.selectExactOffer({ model, colour: "Black" }, [
    { value: 19999, colour: undefined, link: "https://www.flipkart.com/p/xm5" },
  ]);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "unverified");
  assert.equal(JSON.stringify(missing).includes("19999"), false);

  const empty = api.selectExactOffer({ model, colour: "Black" }, []);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "empty");
});

test("Black XM5 suppresses Flipkart Mid Night Blue price and names the mismatch", async () => {
  const harness = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Black",
      colour: "Black",
      price: "23,499",
      asin: "B09XS7JWHH",
    }),
    href: "https://www.amazon.in/dp/B09XS7JWHH",
    responder: siteResponder(),
  });
  await wait();
  const [card, extra] = harness.cards();
  assert.ok(card);
  assert.equal(extra, undefined, "exactly one card is mounted");
  assert.equal(card.getAttribute("data-state"), "mismatch");
  const text = harness.text(card);
  assert.match(text, /No matching Flipkart variant/);
  assert.match(text, /Selected Black/);
  assert.match(text, /Mid Night Blue/);
  assert.doesNotMatch(text, /₹/);
  assert.doesNotMatch(text, /23,499/);
  assert.doesNotMatch(text, /same listed price|lower on Flipkart|higher on Flipkart/);
  assert.equal(card.querySelector("a"), null, "no outbound offer link on a mismatch");
  harness.stop();
  assert.equal(harness.cards().length, 0);
});

test("matching Mid Night Blue and Graphite offers render the verified comparison", async () => {
  const blue = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Mid Night Blue",
      colour: "Mid Night Blue",
      price: "23,499",
      asin: "B0BZP2H373",
    }),
    href: "https://www.amazon.in/dp/B0BZP2H373",
    responder: siteResponder(),
  });
  await wait();
  assert.equal(blue.cards().length, 1);
  const blueCard = blue.cards()[0];
  assert.equal(blueCard.getAttribute("data-state"), "matched");
  const blueText = blue.text(blueCard);
  assert.match(blueText, /Flipkart ₹23,499/);
  assert.match(blueText, /Mid Night Blue/);
  assert.match(blueText, /variant matched/);
  assert.doesNotMatch(blueText, /variant\/location may differ/);
  assert.equal(
    blueCard.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/xm5-blue",
  );
  blue.stop();

  const graphite = createHarness({
    html: amazonPage({
      title: "Logitech MX Master 3S Wireless Performance Mouse - Graphite",
      colour: undefined,
      price: "7,994",
      asin: "B0B11LJ69K",
    }),
    href: "https://www.amazon.in/dp/B0B11LJ69K",
    responder: siteResponder(),
  });
  await wait();
  assert.equal(graphite.cards().length, 1);
  const graphiteCard = graphite.cards()[0];
  assert.equal(graphiteCard.getAttribute("data-state"), "matched");
  const graphiteText = graphite.text(graphiteCard);
  assert.match(graphiteText, /Flipkart ₹7,994/);
  assert.match(graphiteText, /Graphite/);
  assert.match(graphiteText, /variant matched/);
  graphite.stop();
});

test("Silver/White selection suppresses the Blue offer and missing offer colour fails closed", async () => {
  const silver = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - White",
      colour: "Silver",
      price: "23,499",
      asin: "B09XSDMT4F",
    }),
    href: "https://www.amazon.in/dp/B09XSDMT4F",
    responder: siteResponder(),
  });
  await wait();
  const silverCard = silver.cards()[0];
  assert.equal(silverCard.getAttribute("data-state"), "mismatch");
  assert.match(silver.text(silverCard), /Selected Silver/);
  assert.doesNotMatch(silver.text(silverCard), /₹|23,499/);
  assert.equal(silverCard.querySelector("a"), null);
  silver.stop();

  const missingColour = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Black",
      colour: "Black",
      price: "23,499",
      asin: "B09XS7JWHH",
    }),
    href: "https://www.amazon.in/dp/B09XS7JWHH",
    responder: siteResponder({
      "/p/xm5-blue": {
        text: productHtml({
          name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
          color: undefined,
          price: 23499,
        }),
      },
    }),
  });
  await wait();
  const missingCard = missingColour.cards()[0];
  assert.equal(missingCard.getAttribute("data-state"), "unverified");
  assert.match(missingColour.text(missingCard), /variant colour unavailable/);
  assert.doesNotMatch(missingColour.text(missingCard), /₹|23,499/);
  assert.equal(missingCard.querySelector("a"), null);
  missingColour.stop();
});

test("stale variant responses are aborted and late results never overwrite the new key", async () => {
  const harness = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Mid Night Blue",
      colour: "Mid Night Blue",
      price: "23,499",
      asin: "B0BZP2H373",
    }),
    href: "https://www.amazon.in/dp/B0BZP2H373",
    responder: undefined,
    honorAbort: false,
  });
  await wait(1);
  assert.equal(harness.calls.length, 1);
  assert.match(harness.calls[0].url, /flipkart\.com\/search\?q=Sony/);
  harness.calls[0].respond(200, SONY_SEARCH);
  await wait(1);
  assert.equal(harness.calls.length, 2);
  assert.match(harness.calls[1].url, /\/p\/xm5-blue$/);
  assert.equal(harness.cards()[0].getAttribute("data-state"), "loading");

  // The real variant switch happens while the Blue product read is still in flight.
  harness.setPage({
    title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Black",
    colour: "Black",
    price: "23,499",
    asin: "B09XS7JWHH",
    href: "https://www.amazon.in/dp/B09XS7JWHH",
  });
  harness.window.dispatchEvent({ type: "urlchange" });
  assert.equal(harness.calls[1].abortRequested, true, "the in-flight read is aborted");
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0].getAttribute("data-state"), "loading");
  assert.doesNotMatch(harness.cardText(), /₹|23,499|Mid Night Blue · in stock/);

  // Even if the old response arrives anyway, it is rejected by the generation/key guard.
  harness.calls[1].respond(200, PRODUCTS["/p/xm5-blue"]);
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0].getAttribute("data-state"), "loading");
  assert.doesNotMatch(harness.cardText(), /₹|23,499/);

  // The new Black key performs its own search and resolves to a suppressed mismatch.
  const newSearch = harness.calls.find(
    (call, index) => index > 1 && call.url.includes("/search?q=Sony"),
  );
  assert.ok(newSearch, "the new key starts a fresh read");
  newSearch.respond(200, SONY_SEARCH);
  await wait(1);
  const newProduct = harness.calls
    .slice(harness.calls.indexOf(newSearch) + 1)
    .find((call) => call.url.endsWith("/p/xm5-blue"));
  assert.ok(newProduct, "the new key reads its own product page");
  let cursor = harness.calls.indexOf(newProduct);
  const responder = siteResponder();
  for (let guard = 0; guard < 12 && cursor < harness.calls.length; guard++) {
    const call = harness.calls[cursor++];
    if (call.settled) continue;
    const result = responder(call.url);
    if (result) call.respond(result.status || 200, result.text || "");
    await wait(1);
  }
  await wait(1);
  const card = harness.cards()[0];
  assert.equal(card.getAttribute("data-state"), "mismatch");
  assert.match(harness.text(card), /No matching Flipkart variant/);
  assert.doesNotMatch(harness.text(card), /₹|23,499/);
  harness.stop();
});

test("repeated mounts reuse one card, remove duplicates and stop leaves zero residue", async () => {
  const harness = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Mid Night Blue",
      colour: "Mid Night Blue",
      price: "23,499",
      asin: "B0BZP2H373",
    }),
    href: "https://www.amazon.in/dp/B0BZP2H373",
    responder: siteResponder(),
  });
  await wait();
  assert.equal(harness.cards().length, 1);
  const originalCard = harness.cards()[0];
  assert.equal(originalCard.getAttribute("data-state"), "matched");
  const requestCount = harness.calls.length;
  assert.ok(requestCount >= 2, "the search and product reads completed");

  // Re-running on the same key neither duplicates the card nor refetches.
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0], originalCard);
  assert.equal(harness.calls.length, requestCount);

  // A stale duplicate copy from an earlier mount is removed, keeping the one card.
  harness.document.body.appendChild(originalCard.cloneNode(true));
  assert.equal(harness.cards().length, 2);
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0], originalCard);

  // If the host removes the card, the same-key result is reused without a new request.
  originalCard.remove();
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.calls.length, requestCount, "same-key failure/remount does not refetch");
  assert.equal(harness.cards()[0].getAttribute("data-state"), "matched");
  assert.match(harness.cardText(), /Flipkart ₹23,499/);

  const afterRemount = harness.cards()[0];
  harness.stop();
  assert.equal(harness.cards().length, 0);
  assert.equal(harness.document.body.innerHTML.includes(CARD.slice(1)), false, "no card residue");
  for (const observer of harness.observers) assert.equal(observer.observing, false);

  // Late events after stop do nothing.
  harness.setPage({ title: "Sony WH-1000XM5 - Black", colour: "Black", asin: "B09XS7JWHH" });
  harness.window.dispatchEvent({ type: "urlchange" });
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 0);
  assert.equal(harness.calls.length, requestCount);
  assert.equal(afterRemount.isConnected, false);
});

test("actual Amazon twister markup reads the selected colour and suppresses wrong variants", async () => {
  const black = createHarness({
    html: amazonTwisterPage({
      title:
        "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Black",
      colour: "Black",
      asin: "B09XS7JWHH",
    }),
    href: "https://www.amazon.in/dp/B09XS7JWHH?th=1",
    responder: siteResponder(),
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
    html: amazonTwisterPage({
      title:
        "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Mid Night Blue",
      colour: "Mid Night Blue",
      asin: "B0BZP2H373",
    }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder: siteResponder(),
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
    "https://www.flipkart.com/p/xm5-blue",
  );
  blue.stop();
});

test("Flipkart pid-keyed offers stay distinct and product switches re-key and clean up", async () => {
  const search = searchHtml([
    {
      url: "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB&lid=tracking",
      name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
    },
    {
      url: "/p/xm5?pid=ACCHGBCBNHYFSVFZ&lid=tracking",
      name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
    },
  ]);
  const responder = (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/search") {
      if (/WH-1000XM5/i.test(parsed.searchParams.get("q") || "")) return { text: search };
      if (/MX Master 3S/i.test(parsed.searchParams.get("q") || ""))
        return { text: LOGITECH_SEARCH };
      return { status: 404, text: "" };
    }
    if (parsed.pathname === "/p/xm5") {
      if (parsed.searchParams.get("pid") === "ACCHGBCBER76KTUB")
        return {
          text: productHtml({
            name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
            color: "Mid Night Blue",
            price: 23499,
          }),
        };
      if (parsed.searchParams.get("pid") === "ACCHGBCBNHYFSVFZ")
        return {
          text: productHtml({
            name: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones",
            color: "Smoky Pink",
            price: 25989,
          }),
        };
      return { status: 404, text: "" };
    }
    if (parsed.pathname === "/p/mx-graphite") return { text: PRODUCTS["/p/mx-graphite"] };
    return { status: 404, text: "" };
  };

  const page = amazonTwisterPage({
    title:
      "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Mid Night Blue",
    colour: "Mid Night Blue",
    asin: "B0BZP2H373",
  });
  const harness = createHarness({
    html: page,
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder,
  });
  await wait();
  const blueCard = harness.cards()[0];
  assert.equal(blueCard.getAttribute("data-state"), "matched");
  assert.equal(
    blueCard.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/xm5?pid=ACCHGBCBER76KTUB",
  );

  setTwisterSelection(harness.document, harness.location, {
    title:
      "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Black",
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

  setTwisterSelection(harness.document, harness.location, {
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
  const graphiteCard = harness.cards()[0];
  assert.equal(graphiteCard.getAttribute("data-state"), "matched");
  assert.match(harness.text(graphiteCard), /Flipkart ₹7,994/);
  assert.match(harness.text(graphiteCard), /Graphite/);
  assert.equal(
    graphiteCard.querySelector("a")?.getAttribute("href"),
    "https://www.flipkart.com/p/mx-graphite",
  );

  const requestCount = harness.calls.length;
  harness.document.body.appendChild(graphiteCard.cloneNode(true));
  assert.equal(harness.cards().length, 2);
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.cards()[0], graphiteCard);

  graphiteCard.remove();
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 1);
  assert.equal(harness.calls.length, requestCount, "same-key remount reuses the result");

  harness.stop();
  assert.equal(harness.cards().length, 0);
  for (const observer of harness.observers) assert.equal(observer.observing, false);
  harness.window.dispatchEvent({ type: "popstate" });
  harness.notify();
  await wait(1);
  assert.equal(harness.cards().length, 0);
  assert.equal(harness.calls.length, requestCount);

  // A reload starts from a fresh document and mounts the same single card again.
  const reloaded = createHarness({
    html: amazonTwisterPage({
      title:
        "Sony WH-1000XM5 Best Active Noise Cancelling Wireless Bluetooth Over Ear Headphones -Mid Night Blue",
      colour: "Mid Night Blue",
      asin: "B0BZP2H373",
    }),
    href: "https://www.amazon.in/dp/B0BZP2H373?th=1",
    responder,
  });
  await wait();
  assert.equal(reloaded.cards().length, 1);
  assert.equal(reloaded.cards()[0].getAttribute("data-state"), "matched");
  reloaded.stop();
});

test("GM.onStop aborts a pending request and the example CSS stays scoped", async () => {
  const harness = createHarness({
    html: amazonPage({
      title: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Black",
      colour: "Black",
      price: "23,499",
      asin: "B09XS7JWHH",
    }),
    href: "https://www.amazon.in/dp/B09XS7JWHH",
    responder: undefined,
  });
  await wait(1);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].abortRequested, false);
  harness.stop();
  assert.equal(harness.calls[0].abortRequested, true);
  assert.equal(harness.cards().length, 0);
  for (const observer of harness.observers) assert.equal(observer.observing, false);

  assert.match(CSS, /#graft-shopping-comparison-v1/);
  assert.match(CSS, /display:\s*none\s*!important/);
  for (const line of CSS.split("\n")) assert.doesNotMatch(line, /^\s*(?:body|html|\*)\s*\{/);
});
