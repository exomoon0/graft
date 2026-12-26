# Shopping comparison Boost example

A single-site inline Boost for an Amazon.in product page. It reads the selected product and
variant from the page, looks up matching Flipkart offers, and renders one native-looking
comparison card under the buy box title. `comparison.css` scopes the card styles and hides the
sponsored search slots; `comparison.js` is saved as the boost `js`.

This is a reference example, not an automatic install. Test it as a private copy first: save it
with a new name (leaving any existing comparison boost untouched), or export the old boost and
compare its content before deciding to replace it. Never overwrite a live installed boost just
because the example changed.

## What it enforces

- **Exact variant matching.** The selected colour is read from the selected swatch (including
  Amazon's current `li.inline-twister-swatch` / `data-initiallyselected` markup, the twister's
  `Colour: WH-1000XM5, Black` labels, or a title fallback) and normalised (`Mid Night Blue` =
  `Midnight Blue`, `Midnight Black` = `Black`, `Grey` = `Gray`). A Flipkart offer is usable only
  when its model and normalised colour both match. On a mismatch the card names the differing
  fact, for example `No matching Flipkart variant. Selected Black; Flipkart offers Mid Night
Blue.`, and shows no price, comparison, winner label or offer link. Flipkart product links
  keep their `pid` query parameter so two offers that share a path still fetch their own
  variant.
- **Fail closed on missing variant data.** If either side has no usable colour, the card shows
  a neutral variant-unverified state and hides the price rather than assuming a model match is
  enough.
- **Stale variant guard.** Each read is keyed by model, colour and ASIN with a generation
  counter. Changing the swatch, ASIN or single-page URL immediately clears the previous
  evidence; a late response from the old key is discarded, and an in-flight request is
  aborted when possible.
- **Idempotent mount and cleanup.** The script reuses one card element, removes duplicate
  copies, coalesces DOM mutations, reuses an already completed same-key reading instead of
  refetching, and on `GM.onStop` disconnects its observer, removes the `urlchange` listener,
  aborts pending requests and removes the card. It never puts raw error text in the UI.

## Save a private copy

Read `comparison.js` and `comparison.css` from this folder and save them as one boost:

```js
await browser.boosts.save({
  name: "Shopping comparison (variant-guarded)",
  sites: [{ type: "match", value: "https://www.amazon.in/dp/*" }],
  css: /* contents of comparison.css */ "",
  js: /* contents of comparison.js */ "",
});
```

To update an existing private copy later, pass its `id` back to `browser.boosts.save` after
checking the saved content. Reload the product page and verify Black, Silver/White, Mid Night
Blue and a second product such as the MX Master 3S, including a variant switch and reload;
confirm exactly one card remains.

## Tests

`browser/packages/boosts/test/shopping-comparison.test.mjs` exercises the real
`comparison.js` in linkedom pages with fake `GM.xmlHttpRequest` responses: the Black XM5 vs
Flipkart Mid Night Blue mismatch, matching Mid Night Blue and Graphite pages, realistic
twister markup and `pid`-keyed offers, product/variant switches, missing offer colour, delayed
stale responses, duplicate-card reuse, remount and `GM.onStop` cleanup. It touches no network
or browser. Adapt `MODELS` for other products before saving a private copy.
