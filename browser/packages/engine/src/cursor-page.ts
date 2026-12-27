// The one cursor's painter. On web pages it runs in the extension's isolated world (injected with
// chrome.scripting), so its host expandos, state and event bus are invisible to page scripts.
import { CURSOR_MARK, CURSOR_TOKEN_CSS, glideDuration, glidePoint } from "./cursor-mark.js";
import { CURSOR_COMMAND_EVENT, CURSOR_STATE_EVENT } from "./cursor-bus.js";

/** What the painter is showing right now. Nothing shown means the host leaves the page. */
export interface CursorPaint {
  needs?: boolean;
  spotlight?: boolean;
  cursorShown?: boolean;
  opacity?: string;
}

/**
 * Whether anything of the cursor's is on screen. The host (and the extension's buttons beside it)
 * is removed from the page once this is false and stays so: a page with nothing happening on it
 * carries no DOM of ours.
 */
export function cursorVisible(paint: CursorPaint): boolean {
  if (paint.needs === true) return true;
  if (paint.spotlight) return true;
  return paint.cursorShown === true && paint.opacity !== "0";
}

const PAGE_STYLE = [
  ".clean .s,.clean svg.trail{display:none!important}",
  ".c{position:absolute;left:0;top:0;will-change:transform;transition:opacity .18s ease;opacity:0}",
  ".a,.t{position:absolute;left:-1px;top:-1px;filter:drop-shadow(0 1px 2px var(--graft-cursor-shadow));",
  "transition:transform 120ms ease,opacity 120ms ease}",
  ".t{left:-6px;top:-11px;opacity:0}.c.text .a{opacity:0}.c.text .t{opacity:1}",
  ".c.down .a,.c.down .t{transform:scale(.82)}",
  "i{position:absolute;left:-16px;top:-16px;width:32px;height:32px;border-radius:var(--graft-r-half);",
  "border:2px solid var(--graft-island-ripple);background:var(--graft-island-ripple-fill);",
  "box-shadow:0 0 0 1.5px var(--graft-island-ripple-halo),inset 0 0 0 1px var(--graft-island-ripple-halo);",
  "transform:scale(0);opacity:0}",
  "i.on{animation:r 520ms cubic-bezier(.2,.7,.2,1)}@keyframes r{0%{transform:scale(.25);opacity:1}100%{transform:scale(1.6);opacity:0}}",
  "svg.trail{position:absolute;inset:0;width:100%;height:100%;overflow:visible}",
  ".s{position:fixed;left:0;top:0;border-radius:var(--graft-r-12);border:1.5px solid var(--graft-island-ring);",
  "box-shadow:0 0 0 1px var(--graft-island-ring-halo),inset 0 0 0 1px var(--graft-island-ring-halo);",
  "opacity:0;pointer-events:none;",
  "transition:left .25s ease,top .25s ease,width .25s ease,height .25s ease,opacity .2s ease}.s.on{opacity:1}",
  "@media (prefers-reduced-motion: reduce){.c,.a,.t,.s{transition:none!important}i.on{animation:none!important;transform:scale(1);opacity:.85}}",
].join("");

const PAGE_BODY = `
  var styleText = ${JSON.stringify(PAGE_STYLE)};
  var STATE_EVENT = ${JSON.stringify(CURSOR_STATE_EVENT)};
  var COMMAND_EVENT = ${JSON.stringify(CURSOR_COMMAND_EVENT)};
  // The bus lives in the world the painter runs in (the extension's isolated world on web pages),
  // so a page script can neither hear the cursor nor send it commands.
  var bus = globalThis.__cursorBus || (globalThis.__cursorBus = new EventTarget());
  var make = function (tag, attrs, kids, ns) {
    var node = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
    var values = attrs || {};
    for (var name in values) if (Object.prototype.hasOwnProperty.call(values, name)) node.setAttribute(name, values[name]);
    if (kids) node.append.apply(node, kids);
    return node;
  };
  var svg = function (tag, attrs, kids) { return make(tag, attrs, kids, "http://www.w3.org/2000/svg"); };
  var sheet = function (text) { var style = document.createElement("style"); style.textContent = text; return style; };
  // No id, class or data-* attribute on the host: a page script has no selector for the cursor,
  // and the closed shadow root hides everything inside it. The painter finds its own host by a
  // non-enumerable expando instead (invisible to other worlds, and unfathomable without a host).
  var host, created = false;
  var kids = (document.documentElement || document.body).children;
  for (var hi = 0; hi < kids.length; hi++) {
    if (kids[hi].__cursorSurface) { host = kids[hi]; break; }
  }
  if (!host) {
    created = true;
    host = document.createElement("div");
    Object.defineProperty(host, "__cursorSurface", { value: true });
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;contain:strict";
    var root = host.attachShadow({ mode: "closed" });
    var arrow = svg("svg", { class: "a", width: String(mark.width || 22), height: String(mark.height || 20), viewBox: String(mark.viewBox || "0 0 25 23") }, [
      svg("path", { d: String(mark.path || ""), fill: "var(--graft-cursor)", stroke: "var(--graft-cursor-stroke)", "stroke-width": "1.25", "stroke-linejoin": "round" })
    ]);
    var box = String(mark.viewBox || "0 0 25 23").split(" ");
    var noseX = 1.8 / Number(box[2] || 25) * Number(mark.width || 22);
    var noseY = 1.8 / Number(box[3] || 23) * Number(mark.height || 20);
    arrow.style.left = (-noseX) + "px";
    arrow.style.top = (-noseY) + "px";
    root.append(sheet(tokenCss || ""), sheet(styleText), make("div", { class: "w" }, [
      svg("svg", { class: "trail" }),
      make("div", { class: "c" }, [
        make("i"),
        arrow,
        svg("svg", { class: "t", width: String(mark.ibeamWidth || 12), height: String(mark.ibeamHeight || 22), viewBox: String(mark.ibeamViewBox || "0 0 12 22") }, [
          svg("path", { d: String(mark.ibeam || ""), stroke: "var(--graft-cursor-ibeam-casing)", "stroke-width": "4", "stroke-linecap": "round", "stroke-linejoin": "round", fill: "none" }),
          svg("path", { d: String(mark.ibeam || ""), stroke: "var(--graft-cursor-ibeam-core)", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", fill: "none" })
        ])
      ])
    ]));
    var wrap = root.querySelector(".w");
    wrap.append(make("div", { class: "s" }));
    var bornX = typeof update.x === "number" ? update.x + scrollX : (update.start ? update.start.x + scrollX : innerWidth / 2 + scrollX);
    var bornY = typeof update.y === "number" ? update.y + scrollY : (update.start ? update.start.y + scrollY : innerHeight / 2 + scrollY);
    var state = host.__s = {
      root: root, wrap: wrap, cursor: root.querySelector(".c"), ripple: root.querySelector("i"),
      trail: root.querySelector("svg.trail"), spotlight: root.querySelector(".s"),
      pageX: bornX, pageY: bornY, frame: 0, idle: 0, cursorShown: false, agent: false, summoned: false,
      markPath: String(mark && mark.path || "")
    };
    state.emit = function () {
      bus.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: {
        present: true, point: state.point
      }}));
    };
    state.place = function () {
      var x = state.pageX - scrollX, y = state.pageY - scrollY;
      state.cursor.style.transform = "translate(" + x + "px," + y + "px)";
      state.point = { x: Math.round(x), y: Math.round(y) };
      state.publish();
    };
    state.publish = state.emit;
    state.shown = function () {
      return cursorVisible({
        needs: state.wrap.classList.contains("needs"),
        spotlight: state.spotlight.classList.contains("on"),
        cursorShown: state.cursorShown,
        opacity: state.cursor.style.opacity
      });
    };
    state.restSoon = function () {
      clearTimeout(state.restTimer);
      state.restTimer = setTimeout(function () {
        if (state.shown()) return;
        state.restWatch.disconnect();
        cancelAnimationFrame(state.frame);
        bus.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: { present: false } }));
        bus.removeEventListener(COMMAND_EVENT, state.onCommand);
        host.remove();
      }, 1200);
    };
    state.restWatch = new MutationObserver(state.restSoon);
    state.restWatch.observe(state.wrap, { attributes: true, subtree: true, attributeFilter: ["class", "style"] });
    state.restSoon();
    addEventListener("scroll", state.place, { passive: true, capture: true });
    state.onCommand = function (event) {
      var data = event.detail;
      if (!data || typeof data.x !== "number" || typeof data.y !== "number") return;
      if (data.release) state.agent = false;
      applySummon(state, data);
    };
    bus.addEventListener(COMMAND_EVENT, state.onCommand);
    (document.documentElement || document.body).append(host);
    state.place();
  }
  var s = host.__s;
  // The tab the agent drives loaded a new document: the cursor comes straight back at
  // the agent's last point instead of waiting for its next step. A summoned cursor is taken over.
  if (update.resume && update.start && (created || !s.agent)) {
    cancelAnimationFrame(s.frame);
    s.pageX = update.start.x + scrollX; s.pageY = update.start.y + scrollY;
    s.cursorShown = true; s.cursor.style.opacity = "1"; s.agent = true;
    s.place();
  }
  if (update.x !== undefined || update.y !== undefined) { s.cursorShown = true; s.cursor.style.opacity = "1"; }
  if (update.clean !== undefined) s.wrap.classList.toggle("clean", update.clean);
  if (update.needs !== undefined) {
    s.wrap.classList.toggle("needs", Boolean(update.needs));
    if (update.needs) { s.cursor.style.opacity = "1"; s.cursorShown = true; }
    else s.spotlight.classList.remove("on");
  }
  // What the wait is for, as data on the wrapper: a cliff edge (a commitment to approve) is not a
  // bot check, and the styling of each is the host page's to choose.
  if (update.needsKind !== undefined) {
    if (update.needsKind) s.wrap.setAttribute("data-needs-kind", String(update.needsKind));
    else s.wrap.removeAttribute("data-needs-kind");
  }
  if (update.needsAction !== undefined) {
    if (update.needsAction) s.wrap.setAttribute("data-needs-action", String(update.needsAction).slice(0, 40));
    else s.wrap.removeAttribute("data-needs-action");
  }
  s.cursor.classList.remove("idle");
  clearTimeout(s.idle);
  s.idle = setTimeout(function () { s.cursor.classList.add("idle"); }, 2200);
  if (update.text !== undefined) s.cursor.classList.toggle("text", update.text);
  if (update.spotlight) {
    s.spotlight.style.left = update.spotlight.x + "px";
    s.spotlight.style.top = update.spotlight.y + "px";
    s.spotlight.style.width = update.spotlight.width + "px";
    s.spotlight.style.height = update.spotlight.height + "px";
    s.spotlight.classList.add("on");
  }
  if (update.hideSpotlight) s.spotlight.classList.remove("on");
  var summonIgnored = update.summon && s.agent;
  if (!summonIgnored && update.summon) s.summoned = true;
  if (!summonIgnored && (update.summon || update.release)) s.agent = false;
  else if (!summonIgnored && typeof update.x === "number" && typeof update.y === "number") s.agent = true;
  if (!summonIgnored && typeof update.x === "number" && typeof update.y === "number") {
    var toX = update.x + scrollX, toY = update.y + scrollY;
    // Instantaneous placement on press (click/doubleClick/hold) keeps the real cursor and ripple
    // aligned with the actual click target without delaying or blocking browser execution.
    if (update.place || update.press) { cancelAnimationFrame(s.frame); s.pageX = toX; s.pageY = toY; s.place(); if (update.press) press(s); }
    else glideTo(s, toX, toY, false);
    if (update.from) trail(s, update.from.x, update.from.y, update.x, update.y);
  } else if (update.press) press(s);
  if (update.release) rest(s, hostFor(s));
  if (s.publish) { s.publish(); requestAnimationFrame(function () { s.publish(); }); }
  function reduceMotion() { return matchMedia("(prefers-reduced-motion: reduce)").matches; }
  function glideTo(state, toX, toY, pressAfter) {
    var fromX = state.pageX, fromY = state.pageY, distance = Math.hypot(toX - fromX, toY - fromY);
    var duration = reduceMotion() ? 0 : glideDuration(distance);
    cancelAnimationFrame(state.frame);
    if (duration < 1 || distance < 1) {
      state.pageX = toX; state.pageY = toY; state.place();
      if (pressAfter) press(state);
      return;
    }
    var start = performance.now();
    var step = function (now) {
      var t = Math.min(1, (now - start) / duration);
      var next = glidePoint(fromX, fromY, toX, toY, t);
      state.pageX = next.x; state.pageY = next.y; state.place();
      if (t < 1) state.frame = requestAnimationFrame(step);
      else if (pressAfter) press(state);
    };
    state.frame = requestAnimationFrame(step);
  }
  function press(state) {
    state.cursor.classList.add("down");
    setTimeout(function () { state.cursor.classList.remove("down"); }, 140);
    state.ripple.classList.remove("on"); void state.ripple.offsetWidth; state.ripple.classList.add("on");
  }
  function trail(state, x1, y1, x2, y2) {
    var d = "M" + x1 + " " + y1 + " L" + x2 + " " + y2;
    state.trail.replaceChildren(
      svg("path", { d: d, stroke: "var(--graft-island-trail-casing)", "stroke-width": "4.5", "stroke-linecap": "round", "stroke-dasharray": "6 6", fill: "none" }),
      svg("path", { d: d, stroke: "var(--graft-island-trail)", "stroke-width": "2", "stroke-linecap": "round", "stroke-dasharray": "6 6", fill: "none" })
    );
    setTimeout(function () { state.trail.replaceChildren(); }, 900);
  }
  function applySummon(state, data) {
    if (!state || !data || typeof data.x !== "number" || typeof data.y !== "number") return;
    if (data.release) { rest(state, hostFor(state)); return; }
    state.summoned = true;
    if (state.agent) return;
    state.cursorShown = true;
    state.cursor.style.opacity = "1";
    var destX = data.x + scrollX, destY = data.y + scrollY;
    if (data.place) { cancelAnimationFrame(state.frame); state.pageX = destX; state.pageY = destY; state.place(); }
    else glideTo(state, destX, destY, false);
  }
  function hostFor(state) {
    var kids = (document.documentElement || document.body).children;
    for (var i = 0; i < kids.length; i++) if (kids[i].__s === state) return kids[i];
    return null;
  }
  function rest(state, node) {
    state.agent = false;
    state.summoned = false;
    // Letting go hides the glyph itself: while it stayed shown, restSoon kept the host on the page forever. Hidden, the host removes itself once nothing else is shown; a
    // live summon paints it back before that timer fires.
    state.cursorShown = false;
    state.cursor.style.opacity = "0";
    cancelAnimationFrame(state.frame);
    state.wrap.classList.remove("needs");
    state.wrap.removeAttribute("data-needs-kind");
    state.wrap.removeAttribute("data-needs-action");
    state.wrap.classList.remove("clean");
    state.spotlight.classList.remove("on");
    state.publish();
    state.restSoon();
  }
`;

/** Source of the page function. Glide math is the one exported implementation, inlined by source. */
export function cursorFunctionSource(): string {
  return (
    "function (update, tokenCss, mark) {\n" +
    glidePoint.toString() +
    "\n" +
    glideDuration.toString() +
    "\n" +
    cursorVisible.toString() +
    "\n" +
    PAGE_BODY +
    "\n}"
  );
}

/** Expression the engine evaluates. The extension calls the same function with the same arguments. */
export function cursorExpression(update: object): string {
  return (
    "(() => { const apply = " +
    cursorFunctionSource() +
    "; apply(" +
    JSON.stringify(update) +
    ", " +
    JSON.stringify(CURSOR_TOKEN_CSS) +
    ", " +
    JSON.stringify(CURSOR_MARK) +
    "); })()"
  );
}

/** The file a world loads to get the painter (`cursor-page.js`): it leaves `__cursorPaint` behind in
 * that world only. Web pages load it into the extension's isolated world, so the page never sees it. */
export const CURSOR_SCRIPT_FILE = "cursor-page.js";
export function cursorScriptSource(): string {
  return [
    "(() => {",
    "  const paint = " + cursorFunctionSource() + ";",
    "  globalThis.__cursorPaint = paint;",
    "})();",
    "",
  ].join("\n");
}
