// The browser surface beyond the core page API: rendered HTML and page state, page search and
// element styles, frame diagnostics, deterministic extract and collect, settle and emulation,
// request blocking, animation and performance reads, and icon tiles. Everything here is built
// from the steps the engine already has (evaluate, cdp, observe, navigate) so it needs no new
// extension message; the pieces that do (windows, zoom) call the extension directly.

import { fullPageShotApi } from "./full-page-shot.js";

export const browserSurfaceApi =
  `
// ---------- page helpers (serialized into the page) ----------
function __htmlOf(options) {
  // Self-contained (serialized alone into the page): pierce open shadow roots locally.
  var deepQuery = function (selector) {
    var roots = [document];
    for (var index = 0; index < roots.length; index++) {
      var root = roots[index];
      var hit = typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
      if (hit) return hit;
      if (typeof root.querySelectorAll === 'function')
        for (var host of root.querySelectorAll('*')) if (host.shadowRoot) roots.push(host.shadowRoot);
    }
    return null;
  };
  var root = options.selector ? deepQuery(options.selector) : (options.outer ? document.documentElement : document.body);
  if (!root) return { error: 'nothing matches ' + options.selector };
  var clone = root.cloneNode(true);
  if (options.stripScripts !== false) for (var el of clone.querySelectorAll('script,style,noscript,link[rel=stylesheet]')) el.remove();
  for (var attr of ['data-v-7f3a2c1e']) for (var marked of clone.querySelectorAll?.('[' + attr + ']') || []) marked.remove();
  var html = options.outer ? clone.outerHTML : clone.innerHTML;
  var max = Math.max(1000, options.max || 200000);
  return { html: html.length > max ? html.slice(0, max) : html, length: html.length, truncated: html.length > max };
}
function __stateOf() {
  var scroll = { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: Math.round(document.documentElement.scrollHeight), viewport: { width: window.innerWidth, height: window.innerHeight } };
  var headings = [...document.querySelectorAll('h1,h2,h3')].slice(0, 20).map((node) => ({ level: Number(node.tagName.slice(1)), text: (node.innerText || '').trim().slice(0, 200) }));
  var forms = [...document.forms].slice(0, 10).map((form) => ({ action: form.action, method: form.method, fields: [...form.elements].filter((el) => el.name).map((el) => el.name).slice(0, 30) }));
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    fromHistory: performance.getEntriesByType('navigation')[0]?.type || 'navigate',
    scroll,
    headings,
    forms,
    counts: { links: document.links.length, images: document.images.length, iframes: document.querySelectorAll('iframe').length, dialogs: document.querySelectorAll('dialog,[role=dialog]').length, busy: document.querySelectorAll('[aria-busy=true]').length },
  };
}
function __findIn(text, options) {
  var needle = String(text || '').toLowerCase();
  var pattern = options.regex ? new RegExp(text, options.flags || 'i') : null;
  var max = Math.min(Math.max(options.max || 20, 1), 100);
  var matches = [];
  // Open shadow roots are walked too (each root gets its own TreeWalker; a walker never
  // crosses a shadow boundary), so web-component text is findable like light-DOM text.
  // Shadow hits carry shadow: true; light-DOM hits are unchanged.
  var visit = function (root, inShadow) {
    if (!root || matches.length >= max) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (var node = walker.nextNode(); node && matches.length < max; node = walker.nextNode()) {
      var value = (node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!value) continue;
      var hit = pattern ? pattern.test(value) : value.toLowerCase().includes(needle);
      if (!hit) continue;
      var el = node.parentElement;
      if (!el || el.closest('script,style,noscript')) continue;
      matches.push({ text: value.slice(0, 300), tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', id: el.id || undefined, className: typeof el.className === 'string' ? el.className.slice(0, 120) : undefined, ...(inShadow ? { shadow: true } : {}) });
    }
    if (typeof root.querySelectorAll === 'function')
      for (var host of root.querySelectorAll('*')) if (host.shadowRoot) visit(host.shadowRoot, true);
  };
  visit(document.body, false);
  return { matches, count: matches.length, query: String(text) };
}
function __stylesOf(selector, props) {
  // Self-contained (serialized alone into the page): pierce open shadow roots locally.
  var deepQuery = function (selector) {
    var roots = [document];
    for (var index = 0; index < roots.length; index++) {
      var root = roots[index];
      var hit = typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
      if (hit) return hit;
      if (typeof root.querySelectorAll === 'function')
        for (var host of root.querySelectorAll('*')) if (host.shadowRoot) roots.push(host.shadowRoot);
    }
    return null;
  };
  var el = deepQuery(selector);
  if (!el) return { error: 'nothing matches ' + selector };
  var computed = getComputedStyle(el);
  var wanted = props && props.length ? props : ['display', 'position', 'color', 'backgroundColor', 'fontSize', 'fontWeight', 'visibility', 'opacity', 'zIndex', 'width', 'height', 'overflow'];
  var styles = {};
  for (var prop of wanted) styles[prop] = computed.getPropertyValue(prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
  var rect = el.getBoundingClientRect();
  return { selector, tag: el.tagName.toLowerCase(), styles, box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } };
}
function __animationsOf() {
  if (!document.getAnimations) return { animations: [], unsupported: true };
  return { animations: document.getAnimations().slice(0, 100).map((animation) => {
    var effect = animation.effect || {};
    var target = effect.target;
    return {
      name: animation.animationName || animation.id || undefined,
      playState: animation.playState,
      currentTime: animation.currentTime,
      duration: effect.getTiming ? effect.getTiming().duration : undefined,
      iterations: effect.getTiming ? effect.getTiming().iterations : undefined,
      target: target ? (target.tagName ? target.tagName.toLowerCase() + (target.id ? '#' + target.id : '') : undefined) : undefined,
    };
  }) };
}
function __settleOf(quietMs, timeoutMs) {
  return new Promise((done) => {
    var start = Date.now();
    var last = Date.now();
    var lastHtml = document.body ? document.body.innerHTML.length : 0;
    var timer = setInterval(() => {
      var html = document.body ? document.body.innerHTML.length : 0;
      if (html !== lastHtml) { lastHtml = html; last = Date.now(); }
      var quiet = Date.now() - last;
      if (quiet >= quietMs || Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        done({ settled: quiet >= quietMs, quietMs: quiet, waitedMs: Date.now() - start, readyState: document.readyState });
      }
    }, 100);
  });
}
function __collectRows(spec) {
  var textOf = (node) => (node.innerText ?? node.textContent ?? '').trim();
  var normalize = (raw) => {
    if (typeof raw === 'object' && raw) return raw;
    var selector = String(raw || '');
    var all = /\\[\\]$/.test(selector);
    selector = selector.replace(/\\[\\]$/, '').replace(/^\\?/, '').replace(/\\?$/, '');
    var at = selector.lastIndexOf('@');
    return at > 0 ? { selector: selector.slice(0, at), attr: selector.slice(at + 1), all } : { selector, all };
  };
  var readField = (row, raw) => {
    var field = normalize(raw);
    var nodes = [];
    try { nodes = field.selector ? [...row.querySelectorAll(field.selector)] : [row]; } catch { nodes = []; }
    if (field.contains) nodes = nodes.filter((node) => textOf(node).includes(field.contains));
    var picked = field.all ? nodes : nodes.slice(0, 1);
    var values = picked.map((node) => {
      var value = field.property ? node[field.property] : field.attr ? node.getAttribute(field.attr) : textOf(node);
      if (typeof value === 'string') {
        value = value.trim();
        if (field.match) {
          var match = new RegExp(field.match, field.flags || '').exec(value);
          value = match ? (match[field.group ?? 1] ?? match[0]) : null;
        }
        if (typeof value === 'string' && field.strip) value = value.split(field.strip).join('').trim();
        if (value === '') value = null;
      }
      return value;
    });
    if (field.all) return values.filter((value) => value !== null);
    return values[0] ?? (field.default ?? null);
  };
  var setNested = (target, path, value) => {
    var parts = String(path).split('.');
    var current = target;
    for (var part of parts.slice(0, -1)) {
      if (!current[part] || typeof current[part] !== 'object') current[part] = {};
      current = current[part];
    }
    current[parts[parts.length - 1]] = value;
  };
  var read = () => [...document.querySelectorAll(spec.row)].slice(0, spec.max || 200).map((row) => {
    var out = {};
    for (var [name, field] of Object.entries(spec.fields || {})) setNested(out, name, readField(row, field));
    return out;
  });
  var expand = (spec.expand || []).flatMap((entry) => {
    if (/^[\\[#.]/.test(entry)) return [...document.querySelectorAll(entry)];
    return [...document.querySelectorAll('button, a, [role=button]')].filter((node) => textOf(node).toLowerCase().includes(String(entry).toLowerCase()));
  });
  for (var button of expand.slice(0, 40)) { try { button.click(); } catch {} }
  if (!spec.scroll) return read();
  return new Promise((done) => {
    var seen = 0, idle = 0, rounds = 0;
    var timer = setInterval(() => {
      rounds += 1;
      var count = document.querySelectorAll(spec.row).length;
      if (count >= (spec.max || 200) || rounds >= 200) { clearInterval(timer); done(read()); return; }
      if (count === seen) idle += 1; else { idle = 0; seen = count; }
      if (idle >= (spec.idleRounds || 3)) { clearInterval(timer); done(read()); return; }
      window.scrollTo(0, document.body.scrollHeight);
    }, 350);
  });
}
// Chrome's screenshot clip is in page coordinates, not viewport ones: a box read with
// getBoundingClientRect needs the scroll offset added, or a scrolled page crops the wrong area.
// Nothing is scrolled, so the user's view stays where it was.
function __pageClip(box, at, pad, fullSize) {
  var sx = Number(at && at.scrollX) || 0, sy = Number(at && at.scrollY) || 0;
  var width = box.width + pad * 2, height = box.height + pad * 2;
  var scale = fullSize === true ? 1 : Math.min(1, 1200 / Math.max(1, Math.max(width, height)));
  return {x: Math.max(0, box.x + sx - pad), y: Math.max(0, box.y + sy - pad), width: width, height: height, scale: scale};
}
// Vision screenshots stay under 1200 px on their longest side unless {fullSize: true}. The CSS
// viewport is unchanged, so clickAt coordinates still map through the same viewport.
async function __captureFitted(page, params, options, fullPage) {
  if (options && options.fullSize === true) return page.cdp('Page.captureScreenshot', params);
  var metrics = await page.cdp('Page.getLayoutMetrics', {}).catch(function () { return null; });
  if (!metrics) return page.cdp('Page.captureScreenshot', params);
  var view = fullPage ? (metrics.cssContentSize || metrics.contentSize) : (metrics.cssVisualViewport || metrics.visualViewport);
  var width = Number(view && view.width) || 0, height = Number(view && view.height) || 0;
  var longest = Math.max(width, height);
  if (!(longest > 1200)) return page.cdp('Page.captureScreenshot', params);
  var scale = 1200 / longest;
  var clip = fullPage ? {x: 0, y: 0, width: width, height: height, scale: scale}
    : {x: Number(view.pageX) || 0, y: Number(view.pageY) || 0, width: width, height: height, scale: scale};
  return page.cdp('Page.captureScreenshot', Object.assign({}, params, {clip: clip}));
}
function __iconBoxes(max, selector) {
  var textOf = (node) => (node.innerText ?? node.textContent ?? '').trim();
  var nodes = [...document.querySelectorAll(selector || 'button,[role=button],a')];
  return nodes.filter((node) => {
    var rect = node.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8 || rect.width > 160 || rect.height > 160) return false;
    if (textOf(node).length > 0) return false;
    return !!node.querySelector('svg,img');
  }).slice(0, max || 40).map((node, index) => {
    var rect = node.getBoundingClientRect();
    return {
      index,
      label: node.getAttribute('aria-label') || node.getAttribute('title') || node.getAttribute('data-testid') || undefined,
      tag: node.tagName.toLowerCase(),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      scrollX: window.scrollX, scrollY: window.scrollY,
    };
  });
}
// Absolute paths of screenshots this cell saved. The cell result lists them for --json.
var __shotPaths = [];
// A screenshot is saved and returned as {saved: absolute path}. Relative names go under screens/.
// An absolute path is kept when it is inside the session folder or the OS temp directory; anything
// else is saved as screens/<file name> and the result.note says so. The image stays off the printed
// result unless {inline: true} or {save: false}, but code can still read .dataBase64.
// 1000000 is a multiple of 4, so each base64 piece decodes on its own.
async function __saveShot(name, base64) {
  var size = 1000000, at = 0, result;
  do {
    var end = Math.min(base64.length, at + size);
    result = await __call({
      workspace: at ? 'screenshot-append' : 'screenshot',
      name: name,
      value: base64.slice(at, end),
      base64: true,
    });
    at = end;
  } while (at < base64.length);
  return result;
}
async function __savedShot(shot, options) {
  if (!shot.data) throw new Error('SCREENSHOT_CAPTURE_FAILED');
  var mimeType = shot.mimeType || 'image/png';
  var result = {mimeType};
  if (options.save !== false) {
    var asked = String(options.path || options.name || '').replace(/\\\\/g, '/');
    var ext = mimeType === 'image/jpeg' ? 'jpg' : (mimeType.split('/')[1] || 'png');
    var name = asked || ('screens/' + Date.now() + '.' + ext);
    var file = await __saveShot(name, shot.data);
    result.saved = (file && file.path) || name;
    if (result.saved) __shotPaths.push(result.saved);
    if (file && file.note) { result.note = file.note; console.warn('[warn] ' + file.note); }
  }
  Object.defineProperty(result, 'dataBase64', {value: shot.data, enumerable: options.inline === true || options.save === false});
  return result;
}
function __shotName(path, index) {
  var raw = String(path || 'sequence');
  var match = /^(.*?)(\\.[A-Za-z0-9]+)$/.exec(raw);
  var stem = match ? match[1] : raw;
  var ext = match ? match[2] : '.png';
  return stem + '-' + index + ext;
}
async function __sequenceStep(options, wheel) {
  if (options.selector) {
    return page.evaluate(function (arg) {
      var el = document.querySelector(arg.selector);
      if (!el) return false;
      var before = el.scrollTop;
      el.scrollTop = arg.offset;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      return new Promise(function (resolve) {
        requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(el.scrollTop !== before); }); });
      });
    }, { selector: options.selector, offset: options.offset });
  }
  if (options.click) {
    var click = options.click;
    if (typeof click === 'string') return page.locator(click).click();
    if (click && typeof click.x === 'number' && typeof click.y === 'number') return page.clickAt(click.x, click.y);
    throw new Error('INVALID_INPUT: click is a CSS selector or {x, y}');
  }
  var size = await page.evaluate(function () { return { width: innerWidth, height: innerHeight }; });
  var x = Math.max(0, Math.round((Number(size && size.width) || 0) / 2));
  var y = Math.max(0, Math.round((Number(size && size.height) || 0) / 2));
  return page.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x, y: y, deltaX: 0, deltaY: wheel });
}
async function __captureSequence(options) {
  options = options || {};
  var count = Math.min(30, Math.max(1, Math.round(Number(options.steps) || 10)));
  var wheel = Number(options.wheel);
  if (!Number.isFinite(wheel)) wheel = 800;
  var askedWait = options.waitMs === undefined ? 1500 : options.waitMs;
  var waitMs = Math.min(60000, Math.max(0, Number(askedWait) || 0));
  var stop = options.stopWhenUnchanged !== false;
  var saved = [], previous = '';
  for (var index = 0; index < count; index++) {
    await __sequenceStep(options, wheel);
    if (waitMs) await sleep(waitMs);
    var shot = await page.screenshot({ path: __shotName(options.path || options.name, index), ...(options.fullSize === true ? {fullSize: true} : {}) });
    var file = shot && (shot.saved || shot.path);
    if (file) saved.push(String(file));
    var data = (shot && shot.dataBase64) || '';
    if (stop && previous && data && data === previous) break;
    previous = data;
  }
  return saved;
}
function __bytesFromBase64(base64) {
  var binary = atob(base64);
  var bytes = new Uint8Array(binary.length);
  for (var index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// ---------- automatic screenshots and diffs after actions ----------
var __auto = { on: false, screenshots: true, diff: true, save: true, full: false, settleMs: 0, shots: [], last: new Map(), busy: false };
function __options(config = {}) {
  for (var key of ['on', 'screenshots', 'diff', 'save', 'full']) if (config[key] !== undefined) __auto[key] = config[key] === true;
  if (config.settleMs !== undefined) __auto.settleMs = Math.max(0, Math.min(Number(config.settleMs) || 0, 60000));
  return { on: __auto.on, screenshots: __auto.screenshots, diff: __auto.diff, save: __auto.save, full: __auto.full, settleMs: __auto.settleMs };
}
async function __autoAfter(target, step) {
  if (!__auto.on || __auto.busy) return;
  __auto.busy = true;
  try {
    if (__auto.settleMs) { try { await browser.page(target).settle({quietMs: __auto.settleMs, timeoutMs: 10000}); } catch {} }
    if (!__auto.screenshots) return;
    var shot = await __step({op:'observe', target, kind:'screenshot', ...(__auto.full ? {fullSize: true} : {})});
    var data = shot && (shot.data || shot);
    if (!data || !data.dataBase64) return;
    var stamp = new Date().toISOString().replace(/[:.]/g, '-');
    var name = 'screens/' + stamp + '-after-' + String(step.op) + (__auto.full ? '-full' : '') + '.jpg';
    if (__auto.save) await artifact(name, __bytesFromBase64(data.dataBase64));
    var previous = __auto.last.get(__key(target));
    var diff;
    if (__auto.diff && previous) {
      try { diff = await __diffScreenshot(target, previous, {}); }
      catch (error) { diff = { error: String((error && error.message) || error) }; }
    }
    __auto.last.set(__key(target), data.dataBase64);
    __auto.shots.push({ step: step.op, name: __auto.save ? name : null, at: new Date().toISOString(),
      ...(diff ? { diff: { changedRatio: diff.changedRatio, changedPixels: diff.changedPixels, ...(diff.error ? { error: diff.error } : {}) } } : {}) });
  } finally { __auto.busy = false; }
}

// ---------- page additions ----------
function __extendPageSurface(target, base) {
  var observe = base.state;
  var summary = async () => (await __step({op:'evaluate', target, expression: '(' + __stateOf.toString() + ')()'})).data.value;
  return Object.assign(base, {
    // The rendered HTML, with scripts and styles removed by default.
    html: async (options = {}) => (await __step({op:'evaluate', target, expression: '(' + __htmlOf.toString() + ')(' + JSON.stringify({
      selector: options.selector,
      outer: options.outer === true,
      stripScripts: options.stripScripts !== false,
      max: Math.min(Math.max(options.max || 200000, 1000), 1000000),
    }) + ')'})).data.value,
    // page.state() is always bu.state's numbered observation ({query}, {selector}, {max} scope it).
    // Where the page is (url, title, scroll, headings, forms and counts) is page.summary().
    state: (options) => observe(options && typeof options === 'object' ? options : {}),
    summary,
    // Find text on the page without reading all of it.
    find: async (text, options = {}) => (await __step({op:'evaluate', target, expression: '(' + __findIn.toString() + ')(' + JSON.stringify(String(text)) + ',' + JSON.stringify({
      max: options.max || 20,
      regex: options.regex === true,
      flags: options.flags || 'i',
    }) + ')'})).data.value,
    // Computed styles and the box for one element.
    styles: async (selector, options = {}) => (await __step({op:'evaluate', target, expression: '(' + __stylesOf.toString() + ')(' + JSON.stringify(String(selector)) + ',' + JSON.stringify(options.props || []) + ')'})).data.value,
    // Frames: the main document, or one sub-frame by frameKey/frameId, index, name, 'srcdoc' or url.
    mainFrame: async () => __framePage(target, { frameId: '', url: (await page.url()), name: 'main', main: true }),
    frame: async (match) => {
      var frames = await __step({op:'frames', target, action:'list'});
      var list = frames.data || [];
      var wanted = __matchFrame(list, match);
      if (!wanted) throw Error('FRAME_NOT_FOUND: ' + JSON.stringify(match) + '; page.frames() lists ' + list.length + ' frames');
      return __framePage(target, wanted);
    },
    // Every frame with its url, name and whether it is the main document.
    diagnoseFrames: async () => {
      var frames = (await __step({op:'frames', target, action:'list'})).data || [];
      var main = await page.url();
      return { frames: frames.map((frame) => ({ frameId: frame.frameId, url: frame.url, name: frame.name || undefined, main: String(frame.url || '') === String(main) })), count: frames.length };
    },
    // A stable read: fresh tab, readiness, script, validation, retries, cleanup.
    extract: async (spec) => {
      var script = spec.script;
      if (!script) throw Error('EXTRACT_SCRIPT: pass script as an async function over (page, bu) or a page expression');
      var attempts = Math.max(1, Math.min(spec.retries === undefined ? 1 : spec.retries + 1, 5));
      var errors = [];
      for (var attempt = 1; attempt <= attempts; attempt++) {
        var tab;
        try {
          if (spec.url) {
            tab = await browser.openTab(spec.url, { newTab: true, quiet: true });
            page = tab;
            target = tab.target;
          }
          if (spec.ready !== false) await page.waitReady({ timeoutMs: spec.readyTimeoutMs || 10000 });
          var value = await (globalThis.__realmEval || (0, eval))('(' + script + ')(page, bu)');
          var data = await value;
          if (spec.schema && !__validShape(data, spec.schema)) throw Error('EXTRACT_SCHEMA: the value does not match the schema');
          var rows = Array.isArray(data) ? data : (spec.rowKey ? [data] : data);
          if (spec.rowKey && Array.isArray(rows)) {
            var seen = new Set();
            rows = rows.filter((row) => {
              var key = row && typeof row === 'object' ? String(row[spec.rowKey]) : String(row);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          }
          if (spec.format === 'jsonl' && Array.isArray(rows) && spec.out) {
            await artifact(spec.out, rows.map((row) => JSON.stringify(row)).join('\\n'));
          }
          return { ok: true, data: rows, attempts: attempt, url: await page.url() };
        } catch (error) {
          errors.push(String(error && error.message || error));
        } finally {
          if (tab && spec.fresh !== false) { try { await page.close(); } catch {} }
        }
      }
      return { ok: false, attempts, errors };
    },
    // Rows from a list: field specs, expand buttons, scroll, dedupe, JSONL.
    collect: async (spec = {}) => {
      if (!spec.row) throw Error('COLLECT_ROW: pass row as a CSS selector');
      var expression = '(' + __collectRows.toString() + ')(' + JSON.stringify({
        row: spec.row, fields: spec.fields || {}, expand: spec.expand || [], scroll: false,
        max: spec.max || 200, idleRounds: spec.idleRounds || 3,
      }) + ')';
      var list = [], seen = new Set(), idle = 0, rounds = 0;
      var keyOf = (row) => spec.key && row && row[spec.key] !== undefined ? String(row[spec.key]) : JSON.stringify(row);
      while (true) {
        var batch = (await __step({op:'evaluate', target, expression})).data.value || [];
        var added = 0;
        for (var row of batch) {
          var key = spec.dedupe === false ? rounds + ':' + added : keyOf(row);
          if (seen.has(key)) continue;
          seen.add(key);
          list.push(row);
          added += 1;
          if (list.length >= (spec.max || 200)) break;
        }
        rounds += 1;
        if (!spec.scroll || rounds >= 100 || list.length >= (spec.max || 200)) break;
        if (added === 0) idle += 1; else idle = 0;
        if (idle >= (spec.idleRounds || 3)) break;
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await __sleep(350);
      }
      if (spec.out) await artifact(spec.out, list.map((row) => JSON.stringify(row)).join('\\n'));
      return { rows: list, count: list.length, ...(spec.out ? { saved: spec.out } : {}) };
    },
    // Waits until the page is quiet: no loading, no pending requests, quiet for quietMs.
    settle: async (options = {}) => (await __step({op:'settle', target, quietMs: Math.min(Math.max(options.quietMs || 500, 50), 10000), timeoutMs: Math.min(Math.max(options.timeoutMs || 10000, 100), 60000)})).data,    // Screenshot with full-page, annotation, and save choices.
    screenshot: async (options = {}) => {
      if (options.labels) return __labeledScreenshot(target, options);
      if (options.fullPage === true && !options.annotate) {
        var stitched = await __stitchFullPage(page, options);
        if (stitched) return stitched;
      }
      var params = { format: options.format || 'png', captureBeyondViewport: options.fullPage === true };
      if (options.annotate) {
        await __step({op:'evaluate', target, expression: '(' + __annotateShim.toString() + ')(' + JSON.stringify(options.annotate === true ? {} : options.annotate) + ')'});
      }
      var fmt = options.format === 'png' || options.format === 'jpeg' ? options.format : undefined;
      var shot;
      try {
        shot = options.fullPage || options.annotate || options.path || options.name
          ? {data: (await __captureFitted(page, params, options, options.fullPage === true)).data, mimeType: 'image/' + params.format}
          : await __step({op:'observe', target, kind:'screenshot', ...(fmt ? {format: fmt} : {}), ...(options.fullSize === true ? {fullSize: true} : {})}).then((result) => { var shot = (result && result.data) || result || {}; return {data: shot.dataBase64, mimeType: shot.mimeType}; });
      } finally {
        if (options.annotate) await __step({op:'evaluate', target, expression: '(' + __removeAnnotateShim.toString() + ')()'}).catch(() => undefined);
      }
      return __savedShot(shot, options);
    },
    // Wheel or click, then a screenshot, for pages whose content moves without growing the document.
    captureSequence: (options) => __captureSequence(options),
    // Emulation: network conditions, CPU throttle, viewport and touch.
    emulateNetwork: async (options = {}) => page.cdp('Network.emulateNetworkConditions', {
      offline: options.offline === true,
      latency: Math.max(0, options.latency || 0),
      downloadThroughput: options.download === undefined ? -1 : Math.max(0, options.download) * 1024,
      uploadThroughput: options.upload === undefined ? -1 : Math.max(0, options.upload) * 1024,
    }),
    emulateCPU: async (rate) => page.cdp('Emulation.setCPUThrottlingRate', { rate: Math.min(Math.max(Number(rate) || 1, 1), 20) }),
    emulateViewport: async (options = {}) => {
      await page.cdp('Emulation.setDeviceMetricsOverride', {
        width: Math.max(200, Number(options.width) || 1280),
        height: Math.max(200, Number(options.height) || 800),
        deviceScaleFactor: Number(options.scale ?? 1),
        mobile: options.mobile === true,
      });
      if (options.touch !== undefined) await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: options.touch === true });
      return { viewport: { width: options.width || 1280, height: options.height || 800, mobile: options.mobile === true } };
    },
    // The tab's viewport in CSS pixels (420x860 for a phone), until the tab closes; kept across re-attaches.
    setViewportSize: async (size = {}) => {
      var width = Math.round(Number(size.width)), height = Math.round(Number(size.height));
      if (!(width > 0) || !(height > 0)) throw Error('INVALID_INPUT: setViewportSize needs {width, height} in CSS pixels');
      width = Math.min(Math.max(width, 200), 7680);
      height = Math.min(Math.max(height, 200), 4320);
      await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
      return { viewport: { width, height } };
    },
    touch: (enabled = true) => page.cdp('Emulation.setTouchEmulationEnabled', { enabled: enabled !== false }),
    // Stop matching requests before they are sent, or let them through again.
    abort: async (patterns) => page.cdp('Network.setBlockedURLs', { urls: [].concat(patterns).map(String) }),
    abortClear: async () => page.cdp('Network.setBlockedURLs', { urls: [] }),
    animations: async () => (await __step({op:'evaluate', target, expression: '(' + __animationsOf.toString() + ')()'})).data.value,
    performance: async () => {
      await page.cdp('Performance.enable', {});
      var metrics = await page.cdp('Performance.getMetrics', {});
      var values = Object.fromEntries((metrics.metrics || []).map((metric) => [metric.name, metric.value]));
      return { metrics: values, navigation: await page.evaluate(() => {
        var entry = performance.getEntriesByType('navigation')[0];
        return entry ? { domContentLoaded: Math.round(entry.domContentLoadedEventEnd), load: Math.round(entry.loadEventEnd), ttfb: Math.round(entry.responseStart), transferSize: entry.transferSize } : null;
      }) };
    },
    // Writes the rendered HTML (scripts stripped by default) to a workspace file.
    saveHtml: async (name = 'page.html', options = {}) => {
      var html = await page.html(options);
      await artifact(String(name), html.html);
      return { saved: String(name), length: html.length, truncated: html.truncated === true };
    },
    // What automatic screenshots are set to, and the last few they took.
    autoState: () => ({ ...__options(), shots: __auto.shots.slice(-10) }),
    // A Chrome performance trace saved as a workspace artifact.
    trace: async (options = {}) => {
      var events = [];
      var complete;
      var done = new Promise((resolve) => { complete = resolve; });
      // One subscription is set up at a time: two concurrent subscribe steps for the same tab
      // reach Chrome out of order and the second is rejected as a claim conflict.
      var data = page.onCdp('Tracing.dataCollected', (params) => { for (var item of (params.value || [])) events.push(item); });
      await data.ready;
      var finished = page.onCdp('Tracing.tracingComplete', () => { complete(); });
      await finished.ready;
      await page.cdp('Tracing.start', { categories: options.categories || 'devtools.timeline,v8,blink.user_timing,loading', transferMode: 'ReportEvents' });
      await __sleep(Math.min(Math.max(Number(options.seconds) || 2, 0.5), 30) * 1000);
      await page.cdp('Tracing.end', {});
      await Promise.race([done, __sleep(10000)]);
      try { await data.stop(); } catch {}
      try { await finished.stop(); } catch {}
      var name = String(options.out || ('traces/trace-' + Date.now() + '.json'));
      await artifact(name, JSON.stringify({ traceEvents: events }));
      return { saved: name, events: events.length };
    },
    // Sources panel: the page's script files, or where a string or regex appears in them (a
    // signing function, an API path, a key name) with its file, line and the code around it.
    sources: async (options = {}) => {
      var listed = await page.evaluate(() => ({
        files: [...new Set([...document.scripts].map((s) => s.src).filter(Boolean)
          .concat(performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'script').map((e) => e.name)))],
        inline: [...document.scripts].filter((s) => !s.src).map((s) => s.textContent || ''),
      }));
      if (options.search == null) return {files: listed.files, inline: listed.inline.length};
      var max = Math.min(Number(options.max) || 20, 100), hits = [], nl = String.fromCharCode(10);
      var pattern = options.search instanceof RegExp
        ? new RegExp(options.search.source, options.search.flags.includes('g') ? options.search.flags : options.search.flags + 'g')
        : null;
      var scan = (file, text) => {
        var at = 0;
        while (hits.length < max) {
          var index;
          if (pattern) { pattern.lastIndex = at; var found = pattern.exec(text); index = found ? found.index : -1; }
          else index = text.indexOf(String(options.search), at);
          if (index < 0) return;
          var before = text.slice(0, index);
          hits.push({file, line: before.split(nl).length, col: index - before.lastIndexOf(nl) - 1, code: text.slice(Math.max(0, index - 150), index + 250)});
          at = index + 1;
        }
      };
      listed.inline.forEach((text, i) => scan('inline #' + (i + 1), text));
      var files = listed.files.slice(0, 60), unread = [];
      for (var i = 0; i < files.length && hits.length < max; i += 6) {
        await Promise.all(files.slice(i, i + 6).map(async (file) => {
          try { scan(file, String((await browser.fetch(file, {as: 'text'})).text || '')); }
          catch { unread.push(file); }
        }));
      }
      if (options.original) {
        var pageHref = await __reHref(page);
        for (var hit of hits) { var original = await __reOriginal(hit.file, hit.line, hit.col, pageHref).catch(() => undefined); if (original) hit.original = original; }
      }
      return {hits, searched: files.length + listed.inline.length, ...(unread.length ? {unread} : {})};
    },
    // Application panel: storage, IndexedDB databases and their stores, Cache Storage and service
    // workers; {db, store, limit} reads one store's records.
    storage: async (options = {}) => page.evaluate(async (options) => {
      var open = (name) => new Promise((resolve, reject) => { var r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      if (options.db) {
        var db = await open(options.db);
        try {
          var store = db.transaction(options.store, 'readonly').objectStore(options.store);
          var rows = await new Promise((resolve) => { var r = store.getAll(null, Math.min(options.limit || 50, 500)); r.onsuccess = () => resolve(r.result); r.onerror = () => resolve([]); });
          return {db: options.db, store: options.store, records: JSON.parse(JSON.stringify(rows))};
        } finally { db.close(); }
      }
      var databases = [];
      for (var info of (await indexedDB.databases?.()) || []) {
        try {
          var handle = await open(info.name), stores = [];
          for (var name of handle.objectStoreNames) {
            var count = await new Promise((resolve) => { var r = handle.transaction(name, 'readonly').objectStore(name).count(); r.onsuccess = () => resolve(r.result); r.onerror = () => resolve(null); });
            stores.push({name, count});
          }
          handle.close();
          databases.push({name: info.name, version: info.version, stores});
        } catch { databases.push({name: info.name, version: info.version}); }
      }
      var caches = [];
      if (self.caches) for (var key of await self.caches.keys()) caches.push({name: key, entries: (await (await self.caches.open(key)).keys()).length});
      var workers = navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).map((w) => ({scope: w.scope, script: (w.active || w.waiting || w.installing || {}).scriptURL})) : [];
      return {
        localStorage: Object.keys(localStorage), sessionStorage: Object.keys(sessionStorage),
        indexedDB: databases, caches, serviceWorkers: workers,
      };
    }, options),
    // A cropped screenshot of one widget, to look at a verification widget or embedded frame
    // closely before handing it to the user. Finds the selector (default: a visible captcha or
    // challenge frame) through open shadow roots; the box is in top-level viewport pixels.
    widgetShot: async (options = {}) => {
      var find = function (selector) {
        var pattern = /recaptcha|hcaptcha|challenges\.cloudflare|arkoselabs|funcaptcha|captcha-delivery/;
        var roots = [document];
        while (roots.length) {
          var root = roots.shift();
          for (var el of root.querySelectorAll(selector || 'iframe,#px-captcha')) {
            var r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) continue;
            if (!selector && el.tagName === 'IFRAME' && !pattern.test(el.src || '')) continue;
            return {x: r.x, y: r.y, width: r.width, height: r.height, scrollX: window.scrollX, scrollY: window.scrollY, frame: el.tagName === 'IFRAME' ? String(el.src || '').slice(0, 200) : null};
          }
          for (var host of root.querySelectorAll('*')) if (host.shadowRoot) roots.push(host.shadowRoot);
        }
        return null;
      };
      var box = (await __step({op:'evaluate', target, expression: '(' + find.toString() + ')(' + JSON.stringify(options.selector || '') + ')'})).data.value;
      if (!box) return {found: false};
      var pad = Math.max(0, Math.min(64, options.padding ?? 8));
      var clip = __pageClip(box, box, pad, options.fullSize === true);
      var shot = await page.cdp('Page.captureScreenshot', {format: 'png', clip});
      var name = options.path || 'widgets/widget-' + Date.now() + '.png';
      await artifact(name, __bytesFromBase64(shot.data));
      return {found: true, saved: name, box: {x: box.x, y: box.y, width: box.width, height: box.height}, frame: box.frame};
    },
    // Small screenshots of icon-only controls, not the whole page.
    iconTiles: async (options = {}) => {
      var boxes = (await __step({op:'evaluate', target, expression: '(' + __iconBoxes.toString() + ')(' + JSON.stringify(options.max || 30) + ',' + JSON.stringify(options.selector || '') + ')'})).data.value || [];
      var saved = [];
      for (var box of boxes) {
        if (box.box.width < 8 || box.box.height < 8) continue;
        var shot = await page.cdp('Page.captureScreenshot', { format: 'png', clip: __pageClip(box.box, box, 0, options.fullSize === true) });
        var name = (options.folder || 'icons') + '/' + String(box.label || ('icon-' + box.index)).replace(/[^\\w.-]+/g, '-') + '.png';
        await artifact(name, __bytesFromBase64(shot.data));
        saved.push({ label: box.label, name, box: box.box });
      }
      return { tiles: saved, count: saved.length };
    },
  });
}
function __validShape(value, schema) {
  if (schema === 'array' || schema === 'rows') return Array.isArray(value);
  if (schema === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  if (schema && typeof schema === 'object' && schema.required) {
    if (!value || typeof value !== 'object') return false;
    return schema.required.every((key) => value[key] !== undefined);
  }
  return true;
}
// Annotation for screenshots: numbered boxes over interactive elements, as a page overlay.
function __annotateShim() {
  var key = Symbol.for('graft.own.annotate');
  var old = globalThis[key];
  if (old) old.remove();
  var layer = document.createElement('div');
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  var index = 0;
  for (var node of document.querySelectorAll('button,a,[role=button],input,select,textarea')) {
    var rect = node.getBoundingClientRect();
    if (rect.width < 6 || rect.height < 6 || rect.bottom < 0 || rect.top > innerHeight) continue;
    index += 1;
    var box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px;border:2px solid #ff2d55;border-radius:3px;font:12px/1 monospace;color:#fff';
    var tag = document.createElement('span');
    tag.style.cssText = 'background:#ff2d55;padding:1px 3px;position:absolute;left:-2px;top:-16px';
    tag.textContent = String(index);
    box.appendChild(tag);
    layer.appendChild(box);
  }
  document.documentElement.appendChild(layer);
  globalThis[key] = layer;
  return { boxes: index };
}
// Takes the annotation layer off the page after the shot; it is found on the element registry,
// never by an attribute.
function __removeAnnotateShim() {
  var key = Symbol.for('graft.own.annotate');
  var layer = globalThis[key];
  if (layer) layer.remove();
  globalThis[key] = null;
}
` + fullPageShotApi();

// The browser-level additions (windows, zoom) use requests the extension answers directly.
export const browserWindowApi = `
var __windows = Object.freeze({
  list: () => __call({windows:'list'}),
  resize: (windowId, size) => __call({windows:'resize', windowId, width: Math.round(size.width), height: Math.round(size.height)}),
  close: (windowId) => __call({windows:'close', windowId}),
});
var __zoom = (factor, tabId) => __call({windows:'zoom', factor: Math.min(Math.max(Number(factor) || 1, 0.25), 5), ...(tabId === undefined ? {} : {tabId})});
`;
