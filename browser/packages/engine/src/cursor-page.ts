// The one cursor's painter. On web pages it runs in the extension's isolated world (injected with
// chrome.scripting), so its host expandos, state and event bus are invisible to page scripts.
import {
  CURSOR_MARK,
  CURSOR_TOKEN_CSS,
  glideDuration,
  glidePoint,
  pillBeside,
} from "./cursor-mark.js";
import {
  CURSOR_CAPTION_EVENT,
  CURSOR_COMMAND_EVENT,
  CURSOR_PILL_OWNER_EVENT,
  CURSOR_STATE_EVENT,
} from "./cursor-bus.js";

/** What the painter is showing right now. Nothing shown means the host leaves the page. */
export interface CursorPaint {
  needs?: boolean;
  glow?: boolean;
  pill?: boolean;
  spotlight?: boolean;
  callout?: boolean;
  keys?: boolean;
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
  if (paint.glow || paint.pill || paint.spotlight || paint.callout || paint.keys) return true;
  return paint.cursorShown === true && paint.opacity !== "0";
}

// The controlled-tab glow is steady: constant purple from the --graft-island-glow-* tokens
// (319d08b4), never an opacity pulse. A shimmer reads as flashing and is left behind as a strobe.
const PAGE_STYLE = [
  ".g{position:fixed;inset:0;border-radius:var(--graft-r-18);pointer-events:none;opacity:0;transform:none;",
  "box-shadow:inset 0 0 0 1.5px var(--graft-island-glow-line),inset 0 0 22px var(--graft-island-glow-mid),inset 0 0 80px var(--graft-island-glow-soft);",
  "transition:opacity .3s ease}",
  ".g.on{opacity:1}.g.user{opacity:.35}",
  ".needs .g{opacity:0!important}.needs .p{background:var(--graft-island-bg)!important;color:var(--graft-island-ink)}",
  // No needs ring of its own: the spotlight keeps the active state's ring token, so the two
  // cannot drift apart. What says "waiting" is the caption's words and the ask beside the ring.
  // A hand-off has one owner on the page: the isolated-world card beside the ring (or, with the
  // side panel open, the panel's card). The cursor's own pill steps aside so there are never two.
  ".needs .p{display:none!important}",
  ".clean .g,.clean .p,.clean .s,.clean .co,.clean .k,.clean svg.trail{display:none!important}",
  ".c{position:absolute;left:0;top:0;will-change:transform;transition:opacity .18s ease}",
  ".a,.t{position:absolute;left:-1px;top:-1px;filter:drop-shadow(0 1px 2px var(--graft-cursor-shadow));",
  "transition:transform 120ms ease,opacity 120ms ease}",
  ".t{left:-6px;top:-11px;opacity:0}.c.text .a{opacity:0}.c.text .t{opacity:1}",
  ".c.down .a,.c.down .t{transform:scale(.82)}",
  ".g.on~.c .a{animation:halo 2.4s ease-in-out infinite alternate}@keyframes halo{to{filter:drop-shadow(0 0 6px var(--graft-cursor-shadow))}}",
  "@media (prefers-reduced-motion:reduce){.g.on~.c .a{animation:none;filter:drop-shadow(0 0 4px var(--graft-cursor-shadow))}.g{animation:none}}",
  "i{position:absolute;left:-16px;top:-16px;width:32px;height:32px;border-radius:var(--graft-r-half);",
  "border:2px solid var(--graft-island-ripple);background:var(--graft-island-ripple-fill);transform:scale(0);opacity:0}",
  "i.on{animation:r 520ms cubic-bezier(.2,.7,.2,1)}@keyframes r{0%{transform:scale(.25);opacity:1}100%{transform:scale(1.6);opacity:0}}",
  // The pill hugs its words: no dead space after a short "Working", ellipsis past 360px.
  ".p{position:absolute;left:18px;top:20px;display:flex;align-items:center;gap:8px;width:max-content;min-width:0;max-width:360px;box-sizing:border-box;",
  "padding:5px 5px 5px 12px;border-radius:var(--graft-r-full);background:var(--graft-island-bg);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);",
  "color:var(--graft-island-ink);font:500 var(--graft-fs-md)/17px -apple-system,BlinkMacSystemFont,system-ui,Segoe UI,sans-serif;",
  "white-space:nowrap;box-shadow:var(--graft-island-elev);opacity:0;transform:translateY(-3px);",
  "transition:opacity 160ms ease,transform 160ms ease}",
  ".p.on{opacity:1;transform:none}.p.on .ic{pointer-events:auto}.p.on .tr,.p.on .stop{pointer-events:none}",
  ".p .tx{overflow:hidden;text-overflow:ellipsis;min-width:0}.needs .p .tx{display:block;white-space:normal}",
  ".p .sp{width:11px;height:11px;flex:none;border-radius:var(--graft-r-half);border:2px solid var(--graft-island-spin);",
  "border-top-color:var(--graft-island-ink);animation:sp .8s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}",
  ".p .ic{width:24px;height:24px;flex:none;border:0;border-radius:var(--graft-r-half);display:grid;place-items:center;",
  "background:var(--graft-island-line-strong);color:var(--graft-island-ink);font:500 var(--graft-fs-xs)/1 -apple-system,BlinkMacSystemFont,system-ui,Segoe UI,sans-serif;",
  "cursor:pointer;padding:0}.p .ic:hover{background:var(--graft-island-wash-24)}",
  "svg.trail{position:absolute;inset:0;width:100%;height:100%;overflow:visible}",
  ".s{position:fixed;left:0;top:0;border-radius:var(--graft-r-12);border:1px solid var(--graft-island-ring);",
  "box-shadow:none;opacity:0;pointer-events:none;",
  "transition:left .25s ease,top .25s ease,width .25s ease,height .25s ease,opacity .2s ease}.s.on{opacity:1}",
  ".co{position:fixed;max-width:280px;padding:7px 10px;border-radius:var(--graft-r-md);background:var(--graft-island-callout);",
  "color:var(--graft-island-ink);font:500 var(--graft-fs-sm)/16px -apple-system,BlinkMacSystemFont,system-ui,Segoe UI,sans-serif;",
  "box-shadow:var(--graft-island-elev);opacity:0;transform:translateY(4px);",
  "transition:opacity .18s ease,transform .18s ease;pointer-events:none}",
  ".co.on{opacity:1;transform:none}.co b{display:block;font-weight:500}.co span{display:block;opacity:.75;font-size:var(--graft-fs-xs);margin-top:2px}",
  ".k{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(6px);padding:6px 10px;",
  "border-radius:var(--graft-r-8);background:var(--graft-island-keys);color:var(--graft-island-ink);box-shadow:var(--graft-island-elev);",
  "font:500 var(--graft-fs-xs)/14px -apple-system,BlinkMacSystemFont,system-ui,Segoe UI,sans-serif;opacity:0;transition:opacity .18s ease,transform .18s ease;pointer-events:none}",
  ".k.on{opacity:1;transform:translateX(-50%)}",
  // One pill on the page: while the extension's overlay shows the working pill it owns it, and
  // this painter hands it the caption instead of showing a second one.
  ".orb .p{display:none!important}",
].join("");

const PAGE_BODY = `
  var styleText = ${JSON.stringify(PAGE_STYLE)};
  var STATE_EVENT = ${JSON.stringify(CURSOR_STATE_EVENT)};
  var CAPTION_EVENT = ${JSON.stringify(CURSOR_CAPTION_EVENT)};
  var OWNER_EVENT = ${JSON.stringify(CURSOR_PILL_OWNER_EVENT)};
  /** While the agent drives, the pill never goes: it falls back to this between captions. */
  var WORKING = "Working";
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
      make("div", { class: "g" }),
      svg("svg", { class: "trail" }),
      make("div", { class: "c" }, [
        make("i"),
        arrow,
        svg("svg", { class: "t", width: String(mark.ibeamWidth || 12), height: String(mark.ibeamHeight || 22), viewBox: String(mark.ibeamViewBox || "0 0 12 22") }, [
          svg("path", { d: String(mark.ibeam || ""), stroke: "var(--graft-cursor-stroke)", "stroke-width": "2.2", "stroke-linecap": "round", fill: "none" })
        ]),
        make("div", { class: "p" }, [
          make("span", { class: "sp" }),
          make("span", { class: "tx" }),
          // The same ↗ and stop-square the summon box's working bar uses (orb-bars GLYPHS): one
          // expand glyph in every state, never a hamburger that swaps meaning by surface.
          make("button", { class: "ic tr", title: "Open the transcript in the side panel", "aria-label": "Open the transcript" }, [
            svg("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" }, [
              svg("path", { d: "M6 4.5h5.5V10M11.5 4.5 4.5 11.5", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" })
            ])
          ]),
          make("button", { class: "ic stop", title: "Stop", "aria-label": "Stop" }, [
            svg("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" }, [
              svg("path", { d: "M5 5h6v6H5z", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" })
            ])
          ])
        ])
      ])
    ]));
    var wrap = root.querySelector(".w");
    wrap.append(make("div", { class: "s" }), make("div", { class: "co" }), make("div", { class: "k" }));
    var bornX = typeof update.x === "number" ? update.x + scrollX : (update.start ? update.start.x + scrollX : innerWidth / 2 + scrollX);
    var bornY = typeof update.y === "number" ? update.y + scrollY : (update.start ? update.start.y + scrollY : innerHeight / 2 + scrollY);
    var state = host.__s = {
      root: root, wrap: wrap, cursor: root.querySelector(".c"), ripple: root.querySelector("i"),
      glow: root.querySelector(".g"), glowColor: "", pill: root.querySelector(".p"), text: root.querySelector(".p .tx"),
      trail: root.querySelector("svg.trail"), spotlight: root.querySelector(".s"), callout: root.querySelector(".co"),
      keys: root.querySelector(".k"), pageX: bornX, pageY: bornY, frame: 0, idle: 0, hide: 0, type: 0, cursorShown: false, agent: false, summoned: false,
      markPath: String(mark && mark.path || "")
    };
    state.emit = function () {
      bus.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: {
        present: true, point: state.point, controls: state.controls
      }}));
    };
    state.place = function () {
      var x = state.pageX - scrollX, y = state.pageY - scrollY;
      state.cursor.style.transform = "translate(" + x + "px," + y + "px)";
      besidePill(state, x, y);
      state.point = { x: Math.round(x), y: Math.round(y) };
      state.publish();
    };
    state.publish = function () {
      var rect = function (node) {
        if (!node) return null;
        var box = node.getBoundingClientRect();
        if (box.width < 2 || box.height < 2 || box.width > 64 || box.height > 64) return null;
        return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) };
      };
      var first = function (selector) {
        if (!state.pill.classList.contains("on")) return null;
        var nodes = root.querySelectorAll(selector);
        for (var i = 0; i < nodes.length; i++) { var box = rect(nodes[i]); if (box) return box; }
        return null;
      };
      state.controls = { tr: first(".tr"), stop: first(".stop") };
      state.emit();
    };
    state.shown = function () {
      return cursorVisible({
        needs: state.wrap.classList.contains("needs"),
        glow: state.glow.classList.contains("on"),
        pill: state.pill.classList.contains("on"),
        spotlight: state.spotlight.classList.contains("on"),
        callout: state.callout.classList.contains("on"),
        keys: state.keys.classList.contains("on"),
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
        clearTimeout(state.hide); clearTimeout(state.keysHide); clearInterval(state.type);
        bus.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: { present: false } }));
        bus.removeEventListener(COMMAND_EVENT, state.onCommand);
        bus.removeEventListener(OWNER_EVENT, state.onOwner);
        host.remove();
      }, 1200);
    };
    state.restWatch = new MutationObserver(state.restSoon);
    state.restWatch.observe(state.wrap, { attributes: true, subtree: true, attributeFilter: ["class", "style"] });
    state.restSoon();
    state.pill.addEventListener("mouseenter", function () { clearTimeout(state.hide); state.publish(); });
    state.pill.addEventListener("mouseleave", function () {
      if (!state.wrap.classList.contains("needs")) state.hide = setTimeout(function () { settlePill(state); }, 2500);
    });
    addEventListener("scroll", state.place, { passive: true, capture: true });
    state.onCommand = function (event) {
      var data = event.detail;
      if (!data || typeof data.x !== "number" || typeof data.y !== "number") return;
      if (data.release) state.agent = false;
      applySummon(state, data);
    };
    bus.addEventListener(COMMAND_EVENT, state.onCommand);
    // The overlay took or handed back the pill: show this one exactly when it does not.
    state.onOwner = function () {
      state.orb = bus.overlayOwnsPill === true;
      state.wrap.classList.toggle("orb", state.orb);
      if (state.orb && state.pill.classList.contains("on") && state.text.textContent)
        bus.dispatchEvent(new CustomEvent(CAPTION_EVENT, { detail: { text: state.text.textContent, needs: false } }));
      holdPill(state);
    };
    bus.addEventListener(OWNER_EVENT, state.onOwner);
    (document.documentElement || document.body).append(host);
    state.place();
  }
  var s = host.__s;
  s.orb = bus.overlayOwnsPill === true;
  s.wrap.classList.toggle("orb", s.orb);
  // The tab the agent drives loaded a new document: the cursor and its pill come straight back at
  // the agent's last point instead of waiting for its next step. A summoned cursor is taken over.
  if (update.resume && update.start && (created || !s.agent)) {
    cancelAnimationFrame(s.frame);
    s.pageX = update.start.x + scrollX; s.pageY = update.start.y + scrollY;
    s.cursorShown = true; s.cursor.style.opacity = "1"; s.agent = true;
    s.place();
  }
  if (update.glowColor && update.glowColor !== s.glowColor) {
    s.glowColor = update.glowColor;
    // Dynamic Ink: the edge glow and the pill stay neutral bone on obsidian whatever the site's
    // colour, so the cursor reads as one entity on every page.
  }
  if (update.glowOnly && !s.cursorShown) s.cursor.style.opacity = "0";
  if (update.x !== undefined || update.y !== undefined) { s.cursorShown = true; s.cursor.style.opacity = "1"; }
  if (update.glow !== undefined) s.glow.classList.toggle("on", update.glow);
  if (update.glowDim !== undefined) s.glow.classList.toggle("user", update.glowDim);
  if (update.clean !== undefined) s.wrap.classList.toggle("clean", update.clean);
  if (update.needs !== undefined) {
    s.wrap.classList.toggle("needs", Boolean(update.needs));
    if (update.needs) { s.cursor.style.opacity = "1"; s.cursorShown = true; }
    else { s.spotlight.classList.remove("on"); s.pill.classList.remove("on"); }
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
  if (update.callout) paintCallout(s, update.callout);
  if (update.keys && update.keys.length) {
    s.keys.textContent = "⌨ " + update.keys.slice(0, 4).join(" + ");
    s.keys.classList.add("on");
    clearTimeout(s.keysHide);
    s.keysHide = setTimeout(function () { s.keys.classList.remove("on"); }, 2400);
  }
  var summonIgnored = update.summon && s.agent;
  if (!summonIgnored && update.summon) s.summoned = true;
  if (!summonIgnored && (update.summon || update.release)) s.agent = false;
  else if (!summonIgnored && typeof update.x === "number" && typeof update.y === "number") s.agent = true;
  if (!summonIgnored && typeof update.x === "number" && typeof update.y === "number") {
    var toX = update.x + scrollX, toY = update.y + scrollY;
    if (update.place) { cancelAnimationFrame(s.frame); s.pageX = toX; s.pageY = toY; s.place(); if (update.press) press(s); }
    else glideTo(s, toX, toY, Boolean(update.press));
    if (update.from) trail(s, update.from.x, update.from.y, update.x, update.y);
  } else if (update.press) press(s);
  if (update.release) rest(s, hostFor(s));
  else holdPill(s);
  // The waiting state reads "Waiting on you: <msg> · 2m 10s", ticking from the engine's startedAt.
  if (update.needs !== undefined || update.needsStartedAt !== undefined) {
    clearInterval(s.needsTick);
    if (update.needs && typeof update.needsStartedAt === "number") {
      var since = update.needsStartedAt, ask = String(update.needs);
      update.caption = waitingCaption(ask, since);
      s.needsTick = setInterval(function () {
        if (!s.wrap.classList.contains("needs")) { clearInterval(s.needsTick); return; }
        s.text.textContent = waitingCaption(ask, since);
      }, 1000);
    } else if (update.needs) update.caption = update.needs;
  }
  if (!update.needs && update.caption && s.wrap.classList.contains("needs")) update.caption = undefined;
  if (update.caption && !(update.soft && Date.now() - (s.captionAt || 0) < 1500)) paintCaption(s, update);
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
    state.trail.replaceChildren(svg("path", { d: "M" + x1 + " " + y1 + " L" + x2 + " " + y2, stroke: "var(--graft-island-trail)", "stroke-width": "3", "stroke-linecap": "round", "stroke-dasharray": "6 6", fill: "none" }));
    setTimeout(function () { state.trail.replaceChildren(); }, 900);
  }
  function paintCallout(state, callout) {
    state.callout.textContent = "";
    var label = document.createElement("b");
    label.textContent = String(callout.label || "").slice(0, 80);
    state.callout.append(label);
    if (callout.detail) {
      var detail = document.createElement("span");
      detail.textContent = String(callout.detail).slice(0, 120);
      state.callout.append(detail);
    }
    state.callout.style.left = Math.max(8, Math.min(innerWidth - 288, callout.x)) + "px";
    state.callout.style.top = (callout.y > 60 ? callout.y - 44 : callout.y + (callout.height || 0) + 8) + "px";
    state.callout.classList.add("on");
  }
  function waitingCaption(ask, since) {
    var total = Math.max(0, Math.floor((Date.now() - since) / 1000));
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
    var spent = h ? h + "h " + m + "m" : m ? m + "m " + sec + "s" : sec + "s";
    return "Waiting on you: " + ask + " · " + spent;
  }
  function paintCaption(state, next) {
    state.captionAt = Date.now();
    var text = String(next.caption).slice(0, next.needs ? 300 : 120);
    if (state.orb) bus.dispatchEvent(new CustomEvent(CAPTION_EVENT, { detail: { text: text, needs: Boolean(next.needs) } }));
    clearTimeout(state.hide); clearInterval(state.type);
    state.pill.classList.add("on");
    if (next.typing) {
      var shown = 0; var prefix = text.indexOf('"') + 1;
      state.text.textContent = text.slice(0, prefix);
      state.type = setInterval(function () {
        shown += Math.max(1, Math.ceil((text.length - prefix) / 12));
        state.text.textContent = text.slice(0, prefix + shown);
        if (prefix + shown >= text.length) { clearInterval(state.type); measurePill(state); state.place(); }
      }, 22);
    } else state.text.textContent = text;
    measurePill(state);
    state.place();
    if (!next.needs) state.hide = setTimeout(function () { settlePill(state); }, next.transient ? 2000 : 6000);
  }
  // A caption has had its moment. With the agent still driving, the pill stays beside the cursor
  // and says it is working; only a cursor the agent let go loses its pill.
  function settlePill(state) {
    if (state.agent && !state.wrap.classList.contains("needs")) {
      clearInterval(state.type);
      state.text.textContent = WORKING;
      measurePill(state);
      state.place();
      return;
    }
    state.pill.classList.remove("on");
    state.publish();
  }
  // Never a lone agent cursor: while the agent drives, its pill is up (the overlay's when that
  // owns it, this one otherwise).
  function holdPill(state) {
    if (!state.agent || !state.cursorShown || state.wrap.classList.contains("needs")) return;
    if (state.pill.classList.contains("on")) return;
    if (!state.text.textContent) state.text.textContent = WORKING;
    state.pill.classList.add("on");
    measurePill(state);
    state.place();
  }
  // One layout read per caption, not one per animation frame.
  function measurePill(state) {
    var box = state.pill.getBoundingClientRect();
    state.pillW = Math.max(box.width, 80);
    state.pillH = Math.max(box.height, 28);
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
  // The pill rides beside the cursor's tip as one unit, flipped and clamped to stay on screen.
  function besidePill(state, x, y) {
    if (!state.pill.classList.contains("on")) return;
    var at = pillBeside({ x: x, y: y }, { w: state.pillW || 160, h: state.pillH || 28 }, { w: innerWidth, h: innerHeight });
    state.pill.style.left = (at.x - x) + "px";
    state.pill.style.top = (at.y - y) + "px";
  }
  function hostFor(state) {
    var kids = (document.documentElement || document.body).children;
    for (var i = 0; i < kids.length; i++) if (kids[i].__s === state) return kids[i];
    return null;
  }
  function rest(state, node) {
    state.agent = false;
    state.summoned = false;
    // Letting go hides the glyph itself: while it stayed shown, restSoon kept the host (and its
    // glow) on the page forever. Hidden, the host removes itself once nothing else is shown; a
    // live summon paints it back before that timer fires.
    state.cursorShown = false;
    state.cursor.style.opacity = "0";
    cancelAnimationFrame(state.frame);
    clearInterval(state.needsTick);
    clearInterval(state.type);
    state.wrap.classList.remove("needs");
    state.wrap.removeAttribute("data-needs-kind");
    state.wrap.removeAttribute("data-needs-action");
    state.wrap.classList.remove("clean");
    state.glow.classList.remove("on");
    state.pill.classList.remove("on");
    state.spotlight.classList.remove("on");
    state.callout.classList.remove("on");
    state.keys.classList.remove("on");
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
    pillBeside.toString() +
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
