// Local, bounded captcha inspection and assist for browser_code. Everything runs in the tab's
// own DOM with Graft's human-shaped pointer: no third-party solving services, no external ML
// runtimes. captcha.inspect() reports visible challenge stages and saves a tight crop;
// captcha.solve() attempts only simple checkbox, Turnstile and slider stages (at most 3), never
// repeats a rejected stage, and returns handoffRequired:true when a person is needed.
export const browserCaptchaApi = `
var __CAPTCHA_STAGES = ['checkbox', 'turnstile', 'slider', 'image-grid', 'managed-challenge'];

// Page-side: detect visible challenges through open shadow roots and frame elements. The
// returned action points are internal viewport coordinates for solve(); public inspect strips
// them. Kept self-contained because it is serialized into the page.
function __captchaDetectPage(arg) {
  var opts = arg && typeof arg === 'object' ? arg : {};
  var filter = opts.bounds && typeof opts.bounds === 'object' ? opts.bounds : null;
  var vw = Math.max(0, Number(window.innerWidth) || document.documentElement.clientWidth || 0);
  var vh = Math.max(0, Number(window.innerHeight) || document.documentElement.clientHeight || 0);
  var sx = Number(window.scrollX) || 0, sy = Number(window.scrollY) || 0;
  var docId = String((typeof performance !== 'undefined' && performance.timeOrigin) || Date.now()) + '|' + String(location.href || '');
  var stageOrder = ['checkbox', 'turnstile', 'slider', 'image-grid', 'managed-challenge'];
  var out = [];
  var roots = [document], seenRoots = [], allNodes = [];
  for (var ri = 0; ri < roots.length; ri++) {
    var root = roots[ri];
    if (!root || seenRoots.indexOf(root) >= 0) continue;
    seenRoots.push(root);
    var nodes = [];
    try { nodes = root.querySelectorAll('*'); } catch (error) { nodes = []; }
    for (var ni = 0; ni < nodes.length && ni < 20000; ni++) {
      allNodes.push(nodes[ni]);
      if (nodes[ni].shadowRoot) roots.push(nodes[ni].shadowRoot);
    }
  }
  function q(selector) {
    var found = [];
    for (var i = 0; i < seenRoots.length; i++) {
      var list;
      try { list = seenRoots[i].querySelectorAll(selector); } catch (error) { continue; }
      for (var j = 0; j < list.length; j++) found.push(list[j]);
    }
    return found;
  }
  function visibleBox(el) {
    if (!el || el.nodeType !== 1) return null;
    var r;
    try { r = el.getBoundingClientRect(); } catch (error) { return null; }
    if (!r || r.width < 6 || r.height < 6) return null;
    var style;
    try { style = getComputedStyle(el); } catch (error) { style = null; }
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0)) return null;
    if (el.closest && el.closest('[aria-hidden="true"]')) return null;
    var x = Math.max(0, r.left), y = Math.max(0, r.top), right = Math.min(vw, r.right), bottom = Math.min(vh, r.bottom);
    if (right - x < 4 || bottom - y < 4) return null;
    return {x: Math.round(x), y: Math.round(y), width: Math.round(right - x), height: Math.round(bottom - y)};
  }
  function clipped(box) {
    if (!box) return null;
    if (!filter) return box;
    var x1 = Math.max(box.x, filter.x), y1 = Math.max(box.y, filter.y);
    var x2 = Math.min(box.x + box.width, filter.x + filter.width);
    var y2 = Math.min(box.y + box.height, filter.y + filter.height);
    if (x2 - x1 < 4 || y2 - y1 < 4) return null;
    return {x: Math.round(x1), y: Math.round(y1), width: Math.round(x2 - x1), height: Math.round(y2 - y1)};
  }
  function overlap(a, b) {
    var x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
    var x2 = Math.min(a.x + a.width, b.x + b.width), y2 = Math.min(a.y + a.height, b.y + b.height);
    if (x2 <= x1 || y2 <= y1) return 0;
    var area = (x2 - x1) * (y2 - y1);
    return area / Math.max(1, Math.min(a.width * a.height, b.width * b.height));
  }
  function add(stage, autoSolvable, needsVision, rawBox, action) {
    var box = clipped(rawBox);
    if (!box) return false;
    for (var i = 0; i < out.length; i++) {
      if (out[i].stage === stage && overlap(out[i].bounds, box) > 0.35) return false;
    }
    out.push({stage: stage, autoSolvable: !!autoSolvable, needsVision: !!needsVision, bounds: box, action: action || null});
    return true;
  }
  function clickAt(box, offsetX) {
    return {kind: 'click', x: Math.round(box.x + Math.min(offsetX, box.width / 2)), y: Math.round(box.y + box.height / 2)};
  }
  function centerClick(box) {
    return {kind: 'click', x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2)};
  }
  function srcOf(el) {
    return String((el && (el.src || (el.getAttribute && el.getAttribute('src')))) || '');
  }
  function descOf(el) {
    if (!el || !el.getAttribute) return '';
    return [el.id || '', el.className && typeof el.className === 'string' ? el.className : '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '', el.getAttribute('name') || '', el.getAttribute('data-testid') || ''].join(' ');
  }
  function textOf(el) {
    return String((el && (el.innerText || el.textContent)) || '').replace(/\\s+/g, ' ').trim();
  }

  // Widget iframes first: their boxes and URLs are the clearest signal and generic wrappers
  // around them are deduped by overlap.
  var frames = q('iframe');
  for (var fi = 0; fi < frames.length; fi++) {
    var frame = frames[fi], fsrc = srcOf(frame), fb = visibleBox(frame);
    if (!fb) continue;
    if (/challenges\\.cloudflare\\.com/i.test(fsrc)) {
      var tcb = clipped(fb);
      if (tcb) add('turnstile', true, false, fb, clickAt(tcb, Math.min(30, Math.max(12, tcb.width * 0.12))));
    } else if (/recaptcha\\/(api2|enterprise)\\/anchor/i.test(fsrc)) {
      var rcb = clipped(fb);
      if (rcb) add('checkbox', true, false, fb, clickAt(rcb, Math.min(30, Math.max(12, rcb.width * 0.12))));
    } else if (/recaptcha\\/(api2|enterprise)\\/bframe/i.test(fsrc) || /arkoselabs|funcaptcha/i.test(fsrc) || /captcha-delivery\\.com/i.test(fsrc)) {
      add('image-grid', false, true, fb, null);
    } else if (/hcaptcha\\.com/i.test(fsrc)) {
      var hcb = clipped(fb);
      var puzzleFrame = /frame=(challenge|puzzle)|challenge/i.test(fsrc) || fb.height > 160 || fb.width > 400;
      if (puzzleFrame) add('image-grid', false, true, fb, null);
      else if (hcb) add('checkbox', true, false, fb, clickAt(hcb, Math.min(30, Math.max(12, hcb.width * 0.12))));
    }
  }

  // Turnstile containers when no iframe exposed one (closed shadow root, custom element).
  var turnstiles = q('.cf-turnstile, [class*="cf-turnstile"], [data-turnstile-sitekey]');
  for (var ti = 0; ti < turnstiles.length; ti++) {
    var tb = visibleBox(turnstiles[ti]);
    if (!tb) continue;
    var tbox = clipped(tb);
    if (tbox) add('turnstile', true, false, tb, clickAt(tbox, Math.min(30, Math.max(12, tbox.width * 0.12))));
  }

  // Checkbox widgets: known captcha frames/wrappers and robot/human aria/text checkboxes.
  var checkboxEls = q('[role="checkbox"], input[type="checkbox"], .recaptcha-checkbox, #recaptcha-anchor, [class*="recaptcha-checkbox"], .g-recaptcha, .h-captcha, [data-hcaptcha-widget-id], [class*="captcha"][class*="checkbox" i]');
  for (var ci = 0; ci < checkboxEls.length; ci++) {
    var cel = checkboxEls[ci], cb = visibleBox(cel);
    if (!cb) continue;
    var cdesc = descOf(cel), ctext = textOf(cel);
    if (/size=invisible/i.test(srcOf(cel))) continue;
    var signal = /robot|human|verify|captcha|challenge|recaptcha|hcaptcha/i.test(cdesc + ' ' + ctext);
    if (!signal && cel.labels) {
      try { for (var li = 0; li < cel.labels.length; li++) ctext += ' ' + textOf(cel.labels[li]); } catch (error) {}
      signal = /robot|human|verify|captcha|challenge/i.test(ctext);
    }
    var label = cel.closest ? cel.closest('label') : null;
    if (label && /robot|human|verify|captcha|challenge/i.test(textOf(label))) signal = true;
    if (!signal) {
      var parent = cel.parentElement;
      for (var depth = 0; parent && depth < 2; depth++, parent = parent.parentElement) {
        var pt = textOf(parent);
        if (pt.length <= 200 && /i'?m not a robot|i am not a robot|verify you are human|i am human|not a robot/i.test(pt)) { signal = true; break; }
      }
    }
    if (!signal) continue;
    var isNearWidget = /\\.g-recaptcha|\\.h-captcha|recaptcha|hcaptcha|turnstile/i.test(cdesc);
    var cbox = clipped(cb);
    if (cbox) add('checkbox', true, false, cb, isNearWidget ? clickAt(cbox, Math.min(30, Math.max(12, cbox.width * 0.12))) : centerClick(cbox));
  }

  // Sliders: captcha/challenge sliders and drag handles only (not media volume/seek bars).
  var sliderEls = q('input[type="range"], [role="slider"], .captcha-slider, [class*="captcha-slider" i], [class*="slider-captcha" i], [id*="captcha-slider" i], .slide-verify, .nc-container, [class*="geetest" i], [id*="geetest" i], [class*="slider" i][class*="verify" i], [class*="slider" i][class*="challenge" i]');
  function sliderSignal(el) {
    var desc = descOf(el);
    if (/captcha|challenge|verify|geetest|slide[-_ ]?to|drag[-_ ]?to|human|robot/i.test(desc)) return true;
    if (/slide to verify|drag the slider|slide right|verify you are human/i.test(textOf(el))) return true;
    var parent = el.parentElement;
    for (var d = 0; parent && d < 2; d++, parent = parent.parentElement) {
      if (/captcha|challenge|verify|geetest|slide-verify|slider/i.test(descOf(parent))) return true;
      var pt = textOf(parent);
      if (pt.length <= 220 && /slide to verify|drag the slider|slide right to verify|verify you are human/i.test(pt)) return true;
    }
    return false;
  }
  function sliderAction(el, box) {
    var handle = null, track = null;
    var isRange = /^input$/i.test(el.tagName || '') && /range/i.test(el.getAttribute('type') || '');
    if (isRange) { handle = el; track = el; }
    else {
      handle = el.matches && el.matches('[role="slider"]') ? el : el.querySelector('[role="slider"], [class*="handle" i], [class*="thumb" i], [class*="slider-btn" i], [class*="slider-button" i]');
      track = el.querySelector('[class*="track" i], [class*="rail" i], [class*="bar" i]') || el;
    }
    var hb = handle ? visibleBox(handle) : null;
    var tb = track ? visibleBox(track) : null;
    hb = hb || box; tb = tb || box;
    var from = {x: Math.round(hb.x + hb.width / 2), y: Math.round(hb.y + hb.height / 2)};
    var to = {x: Math.round(tb.x + tb.width - Math.max(8, Math.min(12, tb.width * 0.06))), y: from.y};
    if (to.x - from.x < 8) {
      from = {x: Math.round(tb.x + Math.min(12, Math.max(4, tb.width * 0.1))), y: Math.round(tb.y + tb.height / 2)};
      to = {x: Math.round(tb.x + tb.width - Math.max(8, Math.min(12, tb.width * 0.05))), y: from.y};
    }
    var clamp = function (p) { return {x: Math.max(box.x + 1, Math.min(box.x + box.width - 1, p.x)), y: Math.max(box.y + 1, Math.min(box.y + box.height - 1, p.y))}; };
    from = clamp(from); to = clamp(to);
    if (to.x - from.x < 4) to.x = Math.min(box.x + box.width - 1, from.x + 4);
    return {kind: 'drag', from: from, to: to};
  }
  for (var si = 0; si < sliderEls.length; si++) {
    var sel = sliderEls[si], sb = visibleBox(sel);
    if (!sb || !sliderSignal(sel)) continue;
    var sbox = clipped(sb);
    if (sbox) add('slider', true, false, sb, sliderAction(sel, sbox));
  }

  // Image grids and visual puzzles.
  var gridEls = q('#challenge-grid, .captcha-grid, [class*="captcha-grid" i], [id*="challenge-grid" i], .image-grid, [class*="image-grid" i], .image-challenge, [class*="image-challenge" i], [class*="captcha-puzzle" i], [data-captcha-grid], .captcha, [class*="captcha" i], [id*="captcha" i], [role="grid"]');
  var gridCandidates = [];
  for (var gi = 0; gi < gridEls.length; gi++) {
    var gel = gridEls[gi], gb = visibleBox(gel);
    if (!gb) continue;
    var gdesc = descOf(gel), gtext = textOf(gel);
    if (/size=invisible/i.test(srcOf(gel))) continue;
    var tiles = 0;
    try { tiles = gel.querySelectorAll('img, canvas, [role="gridcell"], [role="option"], [role="img"], .tile, [class*="tile" i], [class*="cell" i], [class*="square" i], button').length; } catch (error) { tiles = 0; }
    var hasVisual = /^canvas$|^img$/i.test(gel.tagName || '') || !!(gel.querySelector && gel.querySelector('canvas, img'));
    var gridWords = /click (the )?.*(blue )?squares|select all images|select all squares|click on the image|solve this puzzle|verify you are human|click the blue/i.test(gtext);
    var gridName = /grid|puzzle|tiles|squares|image-challenge|image-grid|captcha-grid/i.test(gdesc);
    var countable = tiles >= 4 || (hasVisual && (gridName || gridWords || /captcha|challenge|verify/i.test(gdesc)));
    if (!(gridName && tiles >= 4) && !(countable && (gridWords || gridName || /captcha|challenge|verify/i.test(gdesc)))) continue;
    // A page-wide captcha wrapper is not the grid: keep candidates bounded.
    if (gtext.length > 2500 || gb.width * gb.height > vw * vh * 0.9) continue;
    gridCandidates.push({el: gel, box: gb, area: gb.width * gb.height});
  }
  gridCandidates.sort(function (a, b) { return a.area - b.area; });
  for (var gc = 0; gc < gridCandidates.length; gc++) add('image-grid', false, true, gridCandidates[gc].box, null);

  // Cloudflare/self-checking managed challenge pages. Added last so interactive widgets win.
  var pageTitle = String(document.title || '');
  var bodyText = textOf(document.body).slice(0, 4000);
  var shortPage = bodyText.length < 2500;
  var managedEl = null;
  var managedSel = '#challenge-form, #cf-challenge-running, #challenge-running, #challenge-stage, #cf-wrapper, .cf-browser-verification, #cf-error-details';
  var managedList = q(managedSel);
  for (var mi = 0; mi < managedList.length; mi++) {
    var mb = visibleBox(managedList[mi]);
    if (mb) { managedEl = mb; break; }
  }
  var managedWording = /just a moment|attention required|checking your browser|checking if the site connection is secure|please wait while we (verify|check)|verifying your browser/i.test(pageTitle + ' ' + bodyText);
  if (managedEl) add('managed-challenge', false, false, managedEl, null);
  else if (managedWording && shortPage && !out.some(function (c) { return c.stage === 'checkbox' || c.stage === 'turnstile' || c.stage === 'slider' || c.stage === 'image-grid'; })) {
    add('managed-challenge', false, false, {x: 0, y: 0, width: vw, height: vh}, null);
  }

  out.sort(function (a, b) {
    var ai = stageOrder.indexOf(a.stage), bi = stageOrder.indexOf(b.stage);
    return ai !== bi ? ai - bi : (a.bounds.y - b.bounds.y) || (a.bounds.x - b.bounds.x);
  });
  return {docId: docId, width: vw, height: vh, scrollX: sx, scrollY: sy, challenges: out};
}

var __captchaRejected = new Map();
function __captchaTarget() {
  if (!__lastTarget) throw Error('NO_TAB: open or attach a tab first (browser.openTab / bu.use)');
  return __lastTarget;
}
function __captchaInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  var n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
function __captchaBounds(value) {
  if (value == null) return null;
  if (typeof value !== 'object') throw Error('INVALID_INPUT: captcha bounds must be {x, y, width, height} or [x, y, width, height]');
  var b = Array.isArray(value) ? {x: value[0], y: value[1], width: value[2], height: value[3]} : value;
  var x = Number(b.x), y = Number(b.y), width = Number(b.width), height = Number(b.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    throw Error('INVALID_INPUT: captcha bounds need finite x, y and positive width, height');
  return {x: Math.round(Math.max(0, x)), y: Math.round(Math.max(0, y)), width: Math.round(width), height: Math.round(height)};
}
function __captchaPublicChallenge(c) {
  return {stage: c.stage, autoSolvable: !!c.autoSolvable, needsVision: !!c.needsVision, bounds: {x: c.bounds.x, y: c.bounds.y, width: c.bounds.width, height: c.bounds.height}};
}
async function __captchaRaw(target, bounds) {
  var raw = await browser.page(target).peek(__captchaDetectPage, {bounds: bounds || null});
  if (!raw || typeof raw !== 'object') raw = {};
  var list = Array.isArray(raw.challenges) ? raw.challenges : [];
  var challenges = [];
  for (var item of list) {
    if (!item || !__CAPTCHA_STAGES.includes(item.stage) || !item.bounds) continue;
    var b = item.bounds;
    var x = Number(b.x), y = Number(b.y), width = Number(b.width), height = Number(b.height);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
    var action = null;
    if (item.action && item.action.kind === 'click' && Number.isFinite(Number(item.action.x)) && Number.isFinite(Number(item.action.y)))
      action = {kind: 'click', x: Number(item.action.x), y: Number(item.action.y)};
    else if (item.action && item.action.kind === 'drag' && item.action.from && item.action.to &&
      [item.action.from.x, item.action.from.y, item.action.to.x, item.action.to.y].every(function (n) { return Number.isFinite(Number(n)); }))
      action = {kind: 'drag', from: {x: Number(item.action.from.x), y: Number(item.action.from.y)}, to: {x: Number(item.action.to.x), y: Number(item.action.to.y)}};
    challenges.push({stage: item.stage, autoSolvable: !!item.autoSolvable, needsVision: !!item.needsVision, bounds: {x: x, y: y, width: width, height: height}, action: action});
  }
  return {
    docId: String(raw.docId || ''),
    width: Number(raw.width) || 0,
    height: Number(raw.height) || 0,
    scrollX: Number(raw.scrollX) || 0,
    scrollY: Number(raw.scrollY) || 0,
    challenges: challenges,
  };
}
async function __captchaCapture(target, raw) {
  if (!raw.challenges.length) return undefined;
  var x1 = Infinity, y1 = Infinity, x2 = 0, y2 = 0;
  for (var c of raw.challenges) {
    x1 = Math.min(x1, c.bounds.x); y1 = Math.min(y1, c.bounds.y);
    x2 = Math.max(x2, c.bounds.x + c.bounds.width); y2 = Math.max(y2, c.bounds.y + c.bounds.height);
  }
  var pad = 6;
  var vw = raw.width || (x2 + pad), vh = raw.height || (y2 + pad);
  x1 = Math.max(0, x1 - pad); y1 = Math.max(0, y1 - pad);
  x2 = Math.min(vw, x2 + pad); y2 = Math.min(vh, y2 + pad);
  var width = Math.max(1, Math.round(x2 - x1)), height = Math.max(1, Math.round(y2 - y1));
  var clip = {
    x: Math.max(0, Math.round(x1 + raw.scrollX)),
    y: Math.max(0, Math.round(y1 + raw.scrollY)),
    width: width,
    height: height,
    scale: 1,
  };
  var shot = await browser.page(target).cdp('Page.captureScreenshot', {format: 'png', clip: clip});
  if (!shot || !shot.data) throw Error('CAPTCHA_CAPTURE_FAILED: Chrome returned no image');
  var name = 'captcha/captcha-' + Date.now() + '.png';
  var saved = await __call({workspace: 'artifact', name: name, value: shot.data, base64: true});
  return (saved && saved.path) || name;
}
async function __captchaInspect(target, bounds) {
  var raw = await __captchaRaw(target, bounds);
  var challenges = raw.challenges.map(__captchaPublicChallenge);
  var result = {detected: challenges.length > 0, challenges: challenges};
  if (result.detected) {
    try {
      var imagePath = await __captchaCapture(target, raw);
      if (imagePath) result.imagePath = imagePath;
    } catch (error) {
      // Detection still stands if capture is unavailable (for example a restricted page).
    }
  }
  return result;
}
function __captchaKey(challenge, docId) {
  var b = challenge.bounds;
  return docId + '|' + challenge.stage + '@' + Math.round((b.x + b.width / 2) / 8) * 8 + ',' + Math.round((b.y + b.height / 2) / 8) * 8;
}
function __captchaRejections(target, docId) {
  var key = __key(target), entry = __captchaRejected.get(key);
  if (!entry || entry.docId !== docId) {
    entry = {docId: docId, stages: new Set()};
    __captchaRejected.set(key, entry);
  }
  return entry;
}
async function __captchaAct(target, challenge) {
  var page = browser.page(target), action = challenge.action;
  if (action.kind === 'click') {
    await page.clickAt(action.x, action.y, {human: true});
    return;
  }
  if (action.kind === 'drag') {
    var from = action.from, to = action.to;
    var dx = to.x - from.x, dy = to.y - from.y;
    var path = [{x: from.x, y: from.y}];
    for (var i = 1; i < 6; i++) {
      var t = i / 6;
      path.push({
        x: Math.round((from.x + dx * t) * 10) / 10,
        y: Math.round((from.y + dy * t + (i % 2 ? -1.5 : 1.5)) * 10) / 10,
      });
    }
    path.push({x: to.x, y: to.y});
    await page.drag({path: path, steps: 24});
    return;
  }
  throw Error('UNSUPPORTED_ACTION: ' + String(action.kind));
}
async function __captchaWait(target, activeKey, budgetMs, deadline) {
  var until = Math.min(deadline, Date.now() + budgetMs), raw = null;
  while (Date.now() < until) {
    await __sleep(Math.min(250, Math.max(1, until - Date.now())));
    raw = await __captchaRaw(target, null);
    if (!raw.challenges.length) return {state: 'cleared', raw: raw};
    if (!raw.challenges.some(function (c) { return __captchaKey(c, raw.docId) === activeKey; })) return {state: 'progressed', raw: raw};
  }
  raw = raw || await __captchaRaw(target, null);
  if (!raw.challenges.length) return {state: 'cleared', raw: raw};
  if (!raw.challenges.some(function (c) { return __captchaKey(c, raw.docId) === activeKey; })) return {state: 'progressed', raw: raw};
  return {state: 'rejected', raw: raw};
}
async function __captchaSolve(target, options) {
  var opts = options && typeof options === 'object' ? options : {};
  var timeoutMs = __captchaInt(opts.timeoutMs, 45000, 100, 120000);
  var maxStages = __captchaInt(opts.maxStages, 3, 1, 3);
  var started = Date.now(), deadline = started + timeoutMs;
  var attempts = [];
  var current = await __captchaRaw(target, null);
  function outcome(reason, solved, handoff, extra) {
    var result = {
      solved: !!solved,
      handoffRequired: !!handoff,
      reason: reason,
      timeoutMs: timeoutMs,
      maxStages: maxStages,
      stagesAttempted: attempts.length,
      attempts: attempts.map(function (a) { return {stage: a.stage, outcome: a.outcome, ms: a.ms, ...(a.reason ? {reason: a.reason} : {})}; }),
      remaining: current.challenges.map(__captchaPublicChallenge),
      elapsedMs: Date.now() - started,
    };
    if (extra) Object.assign(result, extra);
    if (handoff) result.handoff = {kind: 'captcha', wait: true, message: 'Please finish the check in the tab, then continue'};
    return result;
  }
  for (;;) {
    if (!current.challenges.length) return outcome(attempts.length ? 'cleared' : 'no-challenge', true, false);
    if (Date.now() >= deadline) return outcome('timeout', false, true);
    var rejections = __captchaRejections(target, current.docId);
    var candidate = null, blocked = null;
    for (var challenge of current.challenges) {
      if (!challenge.autoSolvable || !challenge.action) continue;
      var key = __captchaKey(challenge, current.docId);
      if (rejections.stages.has(key)) { blocked = blocked || challenge; continue; }
      candidate = challenge;
      break;
    }
    if (!candidate) {
      if (blocked) return outcome('stage-rejected', false, true, {blockedStage: blocked.stage});
      var needsVision = current.challenges.some(function (c) { return c.needsVision; });
      return outcome(needsVision ? 'needs-vision' : 'handoff-required', false, true);
    }
    if (attempts.length >= maxStages) return outcome('max-stages', false, true);
    var attempt = {stage: candidate.stage, outcome: 'pending', ms: 0};
    attempts.push(attempt);
    var t0 = Date.now();
    await __call({humanInput: {target: target}}).catch(function () {});
    try {
      await __captchaAct(target, candidate);
    } catch (error) {
      attempt.outcome = 'error';
      attempt.ms = Date.now() - t0;
      attempt.reason = String(error && error.message || error).slice(0, 200);
      rejections.stages.add(__captchaKey(candidate, current.docId));
      return outcome('action-failed', false, true, {blockedStage: candidate.stage});
    }
    var remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      attempt.outcome = 'timeout';
      attempt.ms = Date.now() - t0;
      return outcome('timeout', false, true);
    }
    var activeKey = __captchaKey(candidate, current.docId);
    var waited = await __captchaWait(target, activeKey, Math.min(3000, remainingMs), deadline);
    current = waited.raw;
    attempt.ms = Date.now() - t0;
    if (waited.state === 'cleared' || waited.state === 'progressed') {
      attempt.outcome = waited.state === 'cleared' ? 'cleared' : 'progressed';
      if (!current.challenges.length) return outcome('cleared', true, false);
      if (attempts.length >= maxStages) return outcome('max-stages', false, true);
      if (Date.now() >= deadline) return outcome('timeout', false, true);
      continue;
    }
    attempt.outcome = 'rejected';
    attempt.reason = 'stage did not clear or change after its action';
    rejections.stages.add(activeKey);
    return outcome('stage-rejected', false, true, {blockedStage: candidate.stage});
  }
}

var captcha = Object.freeze({
  inspect: async (bounds) => __captchaInspect(__captchaTarget(), __captchaBounds(bounds)),
  solve: async (options = {}) => __captchaSolve(__captchaTarget(), options),
});
`;
