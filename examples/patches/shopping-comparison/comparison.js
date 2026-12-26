// Shopping comparison Boost example: exact variant matching, stale-result guards and
// idempotent mounting on an Amazon product page. Save this file's text as the boost `js`
// with comparison.css as the boost `css` (see README.md). No network writes happen here.
//
// The card never shows a competing price when the selected variant is not verified or does
// not match the offer's colour. A late response from an earlier variant or ASIN is dropped.

(function () {
  "use strict";

  const CARD_ID = "graft-shopping-comparison-v1";
  const MAX_PRODUCT_PAGES = 3;
  const REQUEST_TIMEOUT_MS = 15000;
  const OBSERVE_OPTIONS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      "class",
      "aria-checked",
      "aria-selected",
      "aria-label",
      "data-asin",
      "data-defaultasin",
      "data-initiallyselected",
      "value",
    ],
  };

  const MODELS = [
    {
      token: "WH1000XM5",
      match: /\bWH[-\s]?1000XM5\b/i,
      query: "Sony WH-1000XM5",
      min: 15000,
      max: 36000,
    },
    {
      token: "MXMASTER3S",
      match: /\bMX\s+MASTER\s+3S\b/i,
      query: "Logitech MX Master 3S",
      min: 4000,
      max: 12500,
    },
  ];

  const COLOUR_KEYWORDS =
    /\b(black|blue|white|silver|gray|grey|graphite|green|red|pink|purple|gold|golden|beige|brown|orange|yellow|midnight|teal|navy|rose|lavender|cream|ivory|bronze|copper)\b/i;

  function cleanText(value) {
    return String(value == null ? "" : value)
      .replace(/\s+/g, " ")
      .trim();
  }

  function alnumToken(value) {
    return String(value == null ? "" : value)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
  }

  function normalizeKeyText(value) {
    return cleanText(value)
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  const COLOUR_ALIASES = {
    "midnight black": "black",
    "mid night black": "black",
    "jet black": "black",
    "piano black": "black",
    "matte black": "black",
    "space gray": "gray",
  };

  function normalizeColour(value) {
    let text = normalizeKeyText(value).replace(/^colou?r\s+/, "");
    text = text.replace(/\bgrey\b/g, "gray").replace(/\bmid night\b/g, "midnight");
    return COLOUR_ALIASES[text] || text;
  }

  function cleanColourCandidate(raw) {
    const text = cleanText(raw)
      .replace(/^colou?r\s*[:\-]\s*/i, "")
      .replace(/^selected\s+colou?r\s*[:\-]\s*/i, "");
    if (!text) return null;
    // A variant label often leads with the model ("WH-1000XM5, Black"); keep the colour
    // segment and fail closed when no known colour word survives.
    const parts = text
      .split(/\s*(?:[|;\n\r,])+?\s*|\s+[-–—]\s+|\s*(?:\bSize\b|\bStyle\b|\bPattern\b|\bEdition\b|₹)\s*/i)
      .map((part) => cleanText(part))
      .filter(Boolean);
    let chosen = null;
    for (const part of parts) {
      if (!part || part.length > 40 || !COLOUR_KEYWORDS.test(part)) continue;
      const cleaned = cleanText(part.replace(/^(?:selected\s+)?colou?r\s*[:\-]\s*/i, ""));
      if (cleaned && cleaned.length <= 40) chosen = cleaned;
    }
    return chosen;
  }

  function colourFromTitle(title) {
    const text = cleanText(title);
    if (!text) return null;
    const parts = text.split(/\s+[-–—]\s+|,\s+/).filter(Boolean);
    if (parts.length > 1) {
      const last = cleanText(parts[parts.length - 1]);
      if (COLOUR_KEYWORDS.test(last) && last.split(/\s+/).length <= 4) return last;
    }
    const trailing = text.match(/\b([A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*){0,2})\s*$/);
    return trailing && COLOUR_KEYWORDS.test(trailing[1]) ? trailing[1] : null;
  }

  function variantMatch(selected, offer) {
    const selectedColour = normalizeColour(selected && selected.colour);
    if (!selected || !selected.model || !selected.model.token || !selectedColour) {
      return {
        ok: false,
        reason: "unverified",
        selected: cleanText(selected && selected.colour),
        offer: cleanText(offer && offer.colour),
      };
    }
    const offerColour = normalizeColour(offer && offer.colour);
    if (!offerColour) {
      return {
        ok: false,
        reason: "unverified",
        selected: cleanText(selected.colour),
        offer: cleanText(offer && offer.colour),
      };
    }
    if (offerColour !== selectedColour) {
      return {
        ok: false,
        reason: "mismatch",
        selected: cleanText(selected.colour),
        offer: cleanText(offer.colour),
      };
    }
    return {
      ok: true,
      selected: cleanText(selected.colour),
      offer: cleanText(offer.colour),
    };
  }

  function selectExactOffer(selected, offers) {
    if (
      !selected ||
      !selected.model ||
      !selected.model.token ||
      !normalizeColour(selected.colour)
    ) {
      return {
        ok: false,
        reason: "unverified",
        message: "Selected variant colour could not be verified; comparison hidden.",
      };
    }
    const list = (Array.isArray(offers) ? offers : []).filter(
      (offer) => offer && Number.isFinite(Number(offer.value)) && Number(offer.value) > 0,
    );
    if (!list.length) {
      return {
        ok: false,
        reason: "empty",
        message: "No in-stock exact-model Flipkart offer in the accepted band.",
      };
    }
    const withColour = list.filter((offer) => normalizeColour(offer.colour));
    if (!withColour.length) {
      return {
        ok: false,
        reason: "unverified",
        message: "Flipkart variant colour unavailable; comparison hidden.",
      };
    }
    const selectedColour = normalizeColour(selected.colour);
    const exact = withColour
      .filter((offer) => normalizeColour(offer.colour) === selectedColour)
      .sort((a, b) => Number(a.value) - Number(b.value));
    if (exact.length) {
      return {
        ok: true,
        offer: exact[0],
        selected: cleanText(selected.colour),
        message: "",
      };
    }
    const colours = [
      ...new Set(withColour.map((offer) => cleanText(offer.colour)).filter(Boolean)),
    ];
    const selectedLabel = cleanText(selected.colour) || "unknown";
    return {
      ok: false,
      reason: "mismatch",
      colours,
      message: `No matching Flipkart variant. Selected ${selectedLabel}; Flipkart offers ${colours.join(", ")}.`,
    };
  }

  function priceBand(model, amazonPrice) {
    if (amazonPrice && model.min && model.max) {
      return { min: amazonPrice * 0.55, max: amazonPrice * 1.75 };
    }
    if (model.min && model.max) return { min: model.min, max: model.max };
    return null;
  }

  function parseFlipkartUrl(raw) {
    try {
      const url = new URL(String(raw == null ? "" : raw), "https://www.flipkart.com");
      if (url.protocol !== "https:" || url.hostname !== "www.flipkart.com") return null;
      if (url.pathname === "/search" || url.pathname.includes("/p/")) return url;
    } catch {
      // Not a usable URL.
    }
    return null;
  }

  function productLink(url) {
    const pid = url.searchParams.get("pid");
    return url.origin + url.pathname + (pid ? `?pid=${encodeURIComponent(pid)}` : "");
  }

  function readJsonLd(html) {
    const scripts = [
      ...String(html == null ? "" : html).matchAll(
        /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
      ),
    ];
    if (!scripts.length) throw new Error("No structured data");
    const out = [];
    for (const match of scripts) {
      let parsed;
      try {
        parsed = JSON.parse(match[1]);
      } catch {
        continue;
      }
      const stack = [parsed];
      while (stack.length) {
        const value = stack.pop();
        if (Array.isArray(value)) stack.push(...value);
        else if (value && typeof value === "object" && Array.isArray(value["@graph"])) {
          stack.push(...value["@graph"]);
        } else if (value && typeof value === "object") out.push(value);
      }
    }
    if (!out.length) throw new Error("No structured data");
    return out;
  }

  function typeIs(value, type) {
    const actual = value && value["@type"];
    return actual === type || (Array.isArray(actual) && actual.includes(type));
  }

  function candidateLinks(html, model) {
    const rows = readJsonLd(html)
      .filter((item) => typeIs(item, "ItemList"))
      .flatMap((item) => (Array.isArray(item.itemListElement) ? item.itemListElement : []));
    const links = new Set();
    for (const row of rows) {
      const item = row && typeof row === "object" && row.item ? row.item : row;
      const name = cleanText((item && item.name) || (row && row.name));
      const rawUrl = (item && item.url) || (row && row.url);
      if (
        !name ||
        !model.match.test(name) ||
        !alnumToken(name).includes(model.token) ||
        /for business/i.test(name)
      ) {
        continue;
      }
      const url = parseFlipkartUrl(rawUrl);
      if (url && url.pathname.includes("/p/")) links.add(productLink(url));
    }
    return [...links];
  }

  function extractProductOffers(html, link, model) {
    const product = readJsonLd(html)
      .filter((item) => typeIs(item, "Product"))
      .find((item) => {
        const name = cleanText(item.name);
        return model.match.test(name) && alnumToken(name).includes(model.token);
      });
    if (!product) return [];
    const offerList = Array.isArray(product.offers)
      ? product.offers
      : product.offers
        ? [product.offers]
        : [];
    const rawColourValue =
      [product.color, product.colour]
        .concat(offerList.map((offer) => offer && (offer.color || offer.colour)))
        .find((value) => typeof value === "string" && value.trim()) || "";
    const rawColour = cleanColourCandidate(rawColourValue) || colourFromTitle(product.name);
    const out = [];
    for (const offer of offerList) {
      if (!offer || typeof offer !== "object") continue;
      const value = Number(offer.price);
      const currency = String(offer.priceCurrency || product.priceCurrency || "").toUpperCase();
      const availability = String(offer.availability || "");
      if (
        currency !== "INR" ||
        !availability.endsWith("InStock") ||
        !Number.isFinite(value) ||
        value <= 0
      ) {
        continue;
      }
      out.push({
        value,
        link,
        colour: rawColour,
        name: cleanText(product.name),
      });
    }
    return out;
  }

  function detectModel(title) {
    const text = cleanText(title);
    return MODELS.find((model) => model.match.test(text)) || null;
  }

  function amazonPrice() {
    const selectors = [
      "#corePriceDisplay_desktop_feature_div .priceToPay .a-price-whole",
      "#corePrice_feature_div .priceToPay .a-price-whole",
      "#corePrice_feature_div .a-price-whole",
      "#price_inside_buybox",
      "#priceblock_ourprice",
    ];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el || !cleanText(el.textContent)) continue;
      const value = Number(cleanText(el.textContent).replace(/[^0-9.]/g, ""));
      if (Number.isFinite(value) && value > 0) return value;
    }
    const area = document.querySelector("#corePriceDisplay_desktop_feature_div");
    const match = cleanText(area && area.textContent).match(/₹\s*([\d,]+)(?:\.\d\d)?/);
    return match ? Number(match[1].replace(/,/g, "")) : null;
  }

  function colourFromElement(el) {
    if (!el) return null;
    for (const raw of [
      el.getAttribute && el.getAttribute("alt"),
      el.getAttribute && el.getAttribute("title"),
      el.getAttribute && el.getAttribute("aria-label"),
      el.textContent,
    ]) {
      const candidate = cleanColourCandidate(raw);
      if (candidate) return candidate;
    }
    return null;
  }

  function selectedColour(title) {
    const altSelectors = [
      "#variation_color_name li.selected img[alt]",
      "#variation_color_name li[aria-checked='true'] img[alt]",
      "#variation_color_name li[aria-selected='true'] img[alt]",
      "li.inline-twister-swatch.selected img[alt]",
      "li.inline-twister-swatch[aria-checked='true'] img[alt]",
      "li.inline-twister-swatch[aria-selected='true'] img[alt]",
      "li.inline-twister-swatch[data-initiallyselected='true'] img[alt]",
      "#twister li.selected img[alt]",
      "[aria-checked='true'] img[alt]",
      "[aria-selected='true'] img[alt]",
    ];
    for (const selector of altSelectors) {
      const candidate = colourFromElement(document.querySelector(selector));
      if (candidate) return candidate;
    }
    // Amazon's current twister marks the selected swatch on a child or data attribute
    // rather than a `selected` class on the list item itself. Prefer live selected markers
    // over the server-rendered `data-initiallyselected` snapshot.
    const swatches = [...document.querySelectorAll("li.inline-twister-swatch, #variation_color_name li")];
    const marked = (swatch, initial) => {
      if (!swatch) return false;
      const live =
        swatch.classList?.contains("selected") ||
        swatch.getAttribute("aria-checked") === "true" ||
        swatch.getAttribute("aria-selected") === "true" ||
        swatch.querySelector(".a-button-selected, [aria-checked='true'], [aria-selected='true']");
      return live || (initial && swatch.getAttribute("data-initiallyselected") === "true");
    };
    for (const initial of [false, true]) {
      for (const swatch of swatches) {
        if (!marked(swatch, initial)) continue;
        const candidate = colourFromElement(
          swatch.querySelector("img[alt]") ||
            swatch.querySelector("img[title]") ||
            swatch,
        );
        if (candidate) return candidate;
        const altCandidate = cleanColourCandidate(
          swatch.querySelector("img") && swatch.querySelector("img").getAttribute("alt"),
        );
        if (altCandidate) return altCandidate;
      }
    }
    const elementSelectors = [
      "#variation_color_name .selection",
      "#variation_color_name li.selected",
      "li.inline-twister-swatch.selected",
      "#twister li.selected",
      "#variation_color_name .a-button-selected",
      "#inline-twister-expanded-dimension-text-color_name",
      "#inline-twister-dim-title-color_name",
      "[id*='twister-dim-title-color']",
      "[id*='twister-expanded-dimension-text-color']",
    ];
    for (const selector of elementSelectors) {
      const candidate = colourFromElement(document.querySelector(selector));
      if (candidate) return candidate;
    }
    const region = document.querySelector("#variation_color_name");
    const regionColour = cleanColourCandidate(region && region.textContent);
    if (regionColour) return regionColour;
    const body = cleanText(document.body && document.body.textContent);
    const bodyMatch = body.match(/(?:Colour|Color)\s*[:\-]\s*([^₹\n\r|;]{1,80})/i);
    const bodyColour = bodyMatch && cleanColourCandidate(bodyMatch[1]);
    if (bodyColour) return bodyColour;
    return colourFromTitle(title);
  }

  function readAsin() {
    const input = document.querySelector("#ASIN");
    const inputValue = cleanText(
      (input && (input.getAttribute("value") || input.value)) || "",
    ).toUpperCase();
    if (/^[A-Z0-9]{10}$/.test(inputValue)) return inputValue;
    const match = String((typeof location !== "undefined" && location.href) || "").match(
      /\/dp\/([A-Z0-9]{10})/i,
    );
    return match ? match[1].toUpperCase() : "";
  }

  function readSelection() {
    const titleEl = document.querySelector("#productTitle");
    const title = cleanText(titleEl && titleEl.textContent);
    if (!title) return null;
    const model = detectModel(title);
    if (!model) return null;
    const colour = selectedColour(title);
    const colourKey = normalizeColour(colour);
    const asin = readAsin();
    return {
      model,
      title,
      asin,
      colour: colour || null,
      colourKey: colourKey || "",
      key: `${model.token}|${colourKey || "unverified"}|${asin}`,
    };
  }

  let card = null;
  let observer = null;
  let timer = null;
  let stopped = false;
  let generation = 0;
  let state = {
    key: null,
    selection: null,
    status: "idle",
    result: null,
    amazonPrice: null,
    updatedAt: null,
  };
  const activeHandles = new Set();

  function abortPending() {
    for (const handle of [...activeHandles]) {
      activeHandles.delete(handle);
      try {
        if (handle && typeof handle.abort === "function") handle.abort();
      } catch {
        // Already gone.
      }
    }
  }

  function stale(gen) {
    return stopped || gen !== generation;
  }

  function fetchHtml(url) {
    const parsed = parseFlipkartUrl(url);
    if (!parsed || (parsed.pathname !== "/search" && !parsed.pathname.includes("/p/"))) {
      return Promise.reject(new Error("Unapproved URL"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let requestHandle;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        if (requestHandle) activeHandles.delete(requestHandle);
        callback(value);
      };
      requestHandle = GM.xmlHttpRequest({
        method: "GET",
        url: parsed.href,
        timeout: REQUEST_TIMEOUT_MS,
        onload: (response) => {
          if (response && response.status === 200) {
            finish(resolve, String(response.responseText || response.response || ""));
          } else {
            finish(reject, new Error("Flipkart HTTP " + (response && response.status)));
          }
        },
        onerror: () => finish(reject, new Error("Flipkart request failed")),
        ontimeout: () => finish(reject, new Error("Flipkart request timed out")),
        onabort: () => finish(reject, new Error("Flipkart request aborted")),
      });
      if (!settled && requestHandle && typeof requestHandle.abort === "function") {
        activeHandles.add(requestHandle);
      }
    });
  }

  async function load(selection, gen) {
    const ap = amazonPrice();
    const band = priceBand(selection.model, ap);
    if (!band) throw new Error("No accepted price band");
    const searchUrl =
      "https://www.flipkart.com/search?q=" + encodeURIComponent(selection.model.query);
    const searchHtml = await fetchHtml(searchUrl);
    if (stale(gen)) return null;
    const links = candidateLinks(searchHtml, selection.model);
    const offers = [];
    let attempted = 0;
    let failures = 0;
    for (const link of links.slice(0, MAX_PRODUCT_PAGES)) {
      if (stale(gen)) return null;
      attempted++;
      try {
        const html = await fetchHtml(link);
        if (stale(gen)) return null;
        for (const offer of extractProductOffers(html, link, selection.model)) {
          if (offer.value >= band.min && offer.value <= band.max) offers.push(offer);
        }
      } catch {
        if (stale(gen)) return null;
        failures++;
      }
    }
    if (stale(gen)) return null;
    if (attempted > 0 && failures === attempted) throw new Error("Product reads failed");
    return { result: selectExactOffer(selection, offers), amazonPrice: ap };
  }

  function startLoad(selection, gen) {
    load(selection, gen).then(
      (payload) => {
        if (!payload || stale(gen)) return;
        state.status = payload.result.ok ? "matched" : payload.result.reason;
        state.result = payload.result;
        state.amazonPrice = payload.amazonPrice;
        state.updatedAt = new Date();
        render();
      },
      () => {
        if (stale(gen)) return;
        state.status = "unavailable";
        state.result = {
          ok: false,
          reason: "unavailable",
          message: "Flipkart comparison unavailable right now.",
        };
        state.updatedAt = new Date();
        render();
      },
    );
  }

  function pauseObserver() {
    if (observer) observer.disconnect();
  }

  function resumeObserver() {
    if (observer && !stopped && typeof document !== "undefined") {
      observer.observe(document.documentElement, OBSERVE_OPTIONS);
    }
  }

  function mutate(fn) {
    pauseObserver();
    try {
      return fn();
    } finally {
      resumeObserver();
    }
  }

  function anchorFor() {
    const feature = document.querySelector("#title_feature_div");
    if (feature) return feature;
    const title = document.querySelector("#productTitle");
    return title && title.parentElement ? title.parentElement : null;
  }

  function cardsInPage() {
    try {
      return [...document.querySelectorAll("#" + CARD_ID)];
    } catch {
      return [];
    }
  }

  function getOrCreateCard() {
    const found = cardsInPage();
    let node = card && found.includes(card) ? card : found[0] || null;
    for (const other of found) {
      if (other !== node) other.remove();
    }
    if (!node) {
      node = document.createElement("section");
      node.setAttribute("id", CARD_ID);
      node.setAttribute("aria-label", "Flipkart comparison");
    }
    card = node;
    return node;
  }

  function ensureCard() {
    const anchor = anchorFor();
    if (!anchor || !anchor.parentNode) return null;
    const node = getOrCreateCard();
    if (node.parentNode !== anchor.parentNode || node.previousSibling !== anchor) {
      anchor.parentNode.insertBefore(node, anchor.nextSibling);
    }
    return node;
  }

  function priceFmt(value) {
    return "₹" + Number(value).toLocaleString("en-IN");
  }

  function signatureFor() {
    const offer = state.result && state.result.offer;
    return [
      state.key || "",
      state.status,
      (state.result && state.result.message) || "",
      offer ? offer.value : "",
      offer ? offer.link : "",
      offer ? offer.colour : "",
      state.amazonPrice == null ? "" : state.amazonPrice,
      state.selection && state.selection.colour ? state.selection.colour : "",
    ].join("|");
  }

  function appendAll(parent, children) {
    for (const child of children) parent.appendChild(child);
  }

  function render() {
    if (stopped || !state.selection) return;
    const node = ensureCard();
    if (!node) return;
    const signature = signatureFor();
    if (
      node.getAttribute("data-signature") === signature &&
      node.getAttribute("data-key") === (state.key || "") &&
      node.getAttribute("data-state") === state.status
    ) {
      return;
    }
    mutate(() => {
      const target = node;
      while (target.firstChild) target.removeChild(target.firstChild);
      target.setAttribute("data-state", state.status);
      target.setAttribute("data-signature", signature);
      target.setAttribute("data-key", state.key || "");
      target.setAttribute("aria-busy", state.status === "loading" ? "true" : "false");

      const head = document.createElement("strong");
      head.textContent = "Flipkart comparison • live";
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      const info = document.createElement("small");
      const modelLabel = state.selection.model.query;
      const selectedLabel = state.selection.colour || "variant not verified";
      info.textContent = `Model: ${modelLabel} · Selected variant: ${selectedLabel}`;

      if (state.status === "loading") {
        status.textContent = "Searching exact model and variant…";
        appendAll(target, [head, status, info]);
        return;
      }
      if (state.status === "matched" && state.result && state.result.offer) {
        const offer = state.result.offer;
        status.textContent = `Flipkart ${priceFmt(offer.value)} · ${offer.colour} · in stock`;
        const comparison = document.createElement("small");
        if (state.amazonPrice) {
          const diff = Number(offer.value) - Number(state.amazonPrice);
          const verdict =
            diff === 0
              ? "same listed price"
              : diff < 0
                ? `${priceFmt(Math.abs(diff))} lower on Flipkart`
                : `${priceFmt(Math.abs(diff))} higher on Flipkart`;
          comparison.textContent = `Amazon ${priceFmt(state.amazonPrice)} · ${verdict} · variant matched · delivery location may differ`;
        } else {
          comparison.textContent =
            "Amazon current price unavailable · exact variant matched · delivery location may differ";
        }
        const link = document.createElement("a");
        link.setAttribute("href", offer.link);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
        link.textContent = "View live Flipkart offer ↗";
        appendAll(target, [head, status, info, comparison, link]);
        return;
      }
      status.textContent =
        (state.result && state.result.message) || "Flipkart comparison unavailable right now.";
      appendAll(target, [head, status, info]);
    });
  }

  function removeCards() {
    for (const node of cardsInPage()) node.remove();
    card = null;
  }

  function evaluate() {
    if (stopped) return;
    const selection = readSelection();
    if (!selection) {
      generation++;
      abortPending();
      state = {
        key: null,
        selection: null,
        status: "idle",
        result: null,
        amazonPrice: null,
        updatedAt: null,
      };
      mutate(removeCards);
      return;
    }
    if (selection.key !== state.key) {
      generation++;
      const gen = generation;
      abortPending();
      state = {
        key: selection.key,
        selection,
        status: "loading",
        result: null,
        amazonPrice: null,
        updatedAt: null,
      };
      render();
      startLoad(selection, gen);
      return;
    }
    state.selection = selection;
    render();
  }

  function scheduleEvaluate() {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      evaluate();
    }, 0);
  }

  function onUrlChange() {
    evaluate();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    generation++;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    abortPending();
    if (observer) observer.disconnect();
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("urlchange", onUrlChange);
      window.removeEventListener("popstate", onUrlChange);
      window.removeEventListener("hashchange", onUrlChange);
    }
    mutate(removeCards);
  }

  function start() {
    if (
      typeof document === "undefined" ||
      typeof document.documentElement === "undefined" ||
      typeof window === "undefined" ||
      typeof GM === "undefined"
    ) {
      return;
    }
    observer = new MutationObserver(() => scheduleEvaluate());
    observer.observe(document.documentElement, OBSERVE_OPTIONS);
    window.addEventListener("urlchange", onUrlChange);
    window.addEventListener("popstate", onUrlChange);
    window.addEventListener("hashchange", onUrlChange);
    if (typeof GM.onStop === "function") GM.onStop(stop);
    evaluate();
  }

  const internals = {
    CARD_ID,
    MODELS,
    cleanText,
    normalizeKeyText,
    normalizeColour,
    cleanColourCandidate,
    variantMatch,
    selectExactOffer,
    priceBand,
    parseFlipkartUrl,
    readJsonLd,
    candidateLinks,
    extractProductOffers,
    colourFromTitle,
  };
  if (typeof globalThis !== "undefined") globalThis.__graftShoppingComparison = internals;

  start();
})();
