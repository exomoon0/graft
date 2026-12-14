// The hand-off viewer page markup: a full-bleed letterboxed cast (never cropped) with one
// collapsible pill, and click mapping through the painted picture rect. Behaviour (ticket
// spend, refusal, hand-back) stays asserted in tab-handoff.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { tabHandoffHtml } from "../dist/tab-handoff-html.js";

test("the viewer page is full-bleed with a collapsible pill and painted-rect mapping", () => {
  const html = tabHandoffHtml("Tab <One>");
  // No heavy header, no padded main, no rounded screen box: the cast fills the tab.
  assert.doesNotMatch(html, /<header|<main|class="screen"/, "no heavy chrome or boxed screen");
  assert.match(html, /width:100vw;height:100vh/, "cast fills the viewport edge to edge");
  assert.match(html, /object-fit:contain/, "letterboxed, never cropped or distorted");
  assert.match(html, /Tab &#60;One&#62;/, "title is escaped");
  assert.match(html, /id="handback"/, "Hand Back is still there, in the pill");
  // The pill: a dot toggle (expanded by default) controlling the status word + Hand Back.
  assert.match(html, /id="pill"/);
  assert.match(
    html,
    /id="pill-toggle"[^>]*aria-expanded="true"[^>]*aria-controls="pill-body"/,
    "toggle starts expanded and names its body",
  );
  assert.match(html, /id="pill-body"/);
  assert.match(html, /id="status"[^>]*role="status"/, "status word stays announced");
  // Clicks map through the painted picture rect inside the letterbox, not the element box:
  // the coordinate space is the transformed image, bars excluded and clamped at its edge.
  assert.match(html, /function paintedRect\(\)/, "painted rect is computed from the frame");
  assert.match(html, /img\.naturalWidth/, "natural frame size defines the picture");
  assert.match(html, /Math\.min\(rect\.width \/ img\.naturalWidth/, "contain scale is honoured");
});
