// Page-side helpers for the browser_code API, evaluated in the same realm as code-api.ts. Each
// export is spliced into browserCodeApi verbatim, so the realm source is unchanged.

export const browserTabIdHelper = `// One tab-id coercion for every browser helper: a number, a numeric string from a URL/DOM
// attribute, or a tab object carrying one. Undefined when it is not a whole non-negative id.
function __tabId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string') {
    var text = value.trim();
    if (!/^[0-9]+$/.test(text)) return undefined;
    var parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  if (value && typeof value === 'object') {
    var inner = value.tabId !== undefined ? value.tabId : value.id !== undefined ? value.id : value.target && value.target.tabId;
    return __tabId(inner);
  }
  return undefined;
}`;

export const browserEmulationShims = `// Chrome accepts every alert/confirm/prompt by default; this lets the agent decline or answer them.
function __dialogShim(policy) {
  var accept = policy.mode !== 'dismiss';
  window.confirm = (message) => { console.info('[dialog confirm] ' + message + (accept ? ' (accepted)' : ' (dismissed)')); return accept; };
  window.prompt = (message, value) => { console.info('[dialog prompt] ' + message); return accept ? (policy.promptText || value || '') : null; };
  window.alert = (message) => { console.info('[dialog alert] ' + message); };
}
var __devices = {
  iphone: {width: 390, height: 844, scale: 3, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'},
  android: {width: 412, height: 915, scale: 2.625, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'},
  ipad: {width: 820, height: 1180, scale: 2, userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'},
};
function __geolocationShim(coords) {
  var geo = navigator.geolocation;
  if (!geo || !/native code/.test(Function.prototype.toString.call(geo.getCurrentPosition))) return;
  var real = { get: geo.getCurrentPosition.bind(geo), watch: geo.watchPosition.bind(geo) };
  var position = () => ({ coords: { ...coords, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() });
  // Use the real location when it answers: the user's position is more useful than the preset one.
  // Fall back on a denial, and on macOS when the OS location service never answers at all: without
  // a deadline getCurrentPosition hangs the page's evaluate forever instead of giving the coords.
  var answer = (call, ok, fail, options) => {
    var done = false;
    var timer = setTimeout(() => { if (!done) { done = true; ok(position()); } }, 1500);
    var settle = (value, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!error) ok(value);
      else if (error.code === 1) ok(position());
      else if (fail) fail(error);
    };
    return call((value) => settle(value), (error) => settle(undefined, error), options);
  };
  geo.getCurrentPosition = (ok, fail, options) => answer(real.get, ok, fail, options);
  geo.watchPosition = (ok, fail, options) => answer(real.watch, ok, fail, options);
}`;

export const browserInputFieldHelpers = `function __holdMs(options) {
  if (!options || options.ms === undefined || options.ms === null) return undefined;
  var ms = Math.round(Number(options.ms));
  if (!Number.isFinite(ms)) return undefined;
  return Math.max(0, Math.min(15000, ms));
}
function __holdFields(options) {
  var ms = __holdMs(options);
  return ms === undefined ? {} : {ms: ms};
}
function __stepTimeout(options) {
  if (!options) return undefined;
  var raw = options.timeoutMs ?? options.timeout;
  if (raw === undefined || raw === null) return undefined;
  var ms = Math.round(Number(raw));
  return Number.isFinite(ms) ? Math.max(100, Math.min(120000, ms)) : undefined;
}
// Playwright's button and modifiers, as the protocol fields. Unknown names are left out.
function __pointerFields(options) {
  if (!options) return {};
  var fields = {};
  if (options.human === true) fields.human = true;
  var timeoutMs = __stepTimeout(options);
  if (timeoutMs !== undefined) fields.timeoutMs = timeoutMs;
  var button = String(options.button || '').toLowerCase();
  if ({left:1, middle:1, right:1, back:1, forward:1}[button]) fields.button = button;
  var raw = options.modifiers;
  if (raw === undefined || raw === null || raw === '') return fields;
  var alias = {command:'meta', ctrl:'control'};
  var names = Array.isArray(raw) ? raw : String(raw).split(/[+,]/);
  var modifiers = [];
  for (var i = 0; i < names.length && modifiers.length < 4; i++) {
    var key = alias[String(names[i]).trim().toLowerCase()] || String(names[i]).trim().toLowerCase();
    if ({alt:1, control:1, meta:1, shift:1}[key] && modifiers.indexOf(key) < 0) modifiers.push(key);
  }
  if (modifiers.length) fields.modifiers = modifiers;
  return fields;
}`;

/**
 * The realm runs in the local Graft process and has no network of its own. Route plain fetch
 * through browser.fetch (the extension's host permissions and the user's cookies), so a check or
 * a cell reads the same URLs the agent could, and hand back a real Response.
 */
export const browserFetchCompat = `
globalThis.fetch = async function (input, init) {
  var request = input && typeof input === 'object' && typeof input.url === 'string' ? input : undefined;
  var url = typeof input === 'string' ? input : request ? request.url : String(input);
  var options = Object.assign({},
    request ? {method: request.method, headers: request.headers, body: request.body} : {},
    init || {});
  if (options.signal) delete options.signal;
  var answer = await browser.fetch(url, options);
  var headers = new Headers();
  var raw = answer.headers || {};
  for (var name of Object.keys(raw)) headers.set(name, String(raw[name]));
  var body = answer.text !== undefined ? answer.text : answer.json !== undefined ? JSON.stringify(answer.json) : '';
  var status = answer.status || 200;
  var none = status === 204 || status === 205 || status === 304;
  return new Response(none ? null : body, {status, headers});
};
`;

/**
 * One drag call for both shapes: page.drag(x, y, toX, toY) as it always was, and page.drag({path:
 * [{x, y}, …], steps}) for a curved slider, a drawing or a route around a drop zone. Coordinates
 * are viewport pixels; the engine presses at the first point and releases at the last.
 */
export const browserDragHelper = `
function __drag(target, xOrOptions, y, toX, toY) {
  var given = typeof xOrOptions === 'object' && xOrOptions ? xOrOptions : {x: xOrOptions, y, toX, toY};
  var path = Array.isArray(given.path)
    ? given.path.map((p) => ({x: Number(p && p.x), y: Number(p && p.y)})).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).slice(0, 64)
    : null;
  if (path && path.length < 2) throw Error('INVALID_TARGET: drag({path}) needs at least two {x, y} points');
  var from = path ? path[0] : {x: Number(given.x), y: Number(given.y)};
  var to = path ? path[path.length - 1] : {x: Number(given.toX), y: Number(given.toY)};
  if (![from.x, from.y, to.x, to.y].every((n) => Number.isFinite(n))) throw Error('INVALID_TARGET: drag needs x, y, toX and toY (or a path)');
  return __step(Object.assign({op:'pointer',target,action:'drag',x:from.x,y:from.y,toX:to.x,toY:to.y},
    path ? {path} : {},
    given.steps !== undefined ? {steps: Math.max(1, Math.min(200, Math.floor(Number(given.steps)) || 20))} : {}));
}
`;

// browser.clickExtensionOverlay / browser.evictAutofillOverlay: closed shadow roots and
// chrome-extension:// iframes are invisible to page JS, so both resolve a tab and go through the
// kernel's protocol effect. Defined here to keep code-api.ts under the source line limit.
export const browserOverlayApi = `
function __overlayTarget(options) {
  return options.target ? __targetNow(options.target) : (__lastTarget || browser.activeTab().then(page => page.target));
}
async function __overlayCall(key, options) {
  return __call({[key]: Object.assign({}, options, {target: await __overlayTarget(options)})});
}
const __overlayApi = {
  clickExtensionOverlay: (options = {}) => __overlayCall('extensionOverlay', options),
  evictAutofillOverlay: (options = {}) => __overlayCall('autofillOverlay', options),
};
`;

export const browserNavigationHelpers = `// Waits in 8 s steps (the engine's cap per wait) until the download leaves in_progress.
async function __downloadDone(target, started, timeoutMs) {
  var until = Date.now() + timeoutMs, item = started;
  while (item && item.state === 'in_progress' && Date.now() < until)
    item = (await __step({op:'downloads',target,action:'wait',downloadId:started.downloadId,timeoutMs:Math.min(8000, Math.max(0, until - Date.now()))})).data;
  if (!item || item.state !== 'complete') throw Error('DOWNLOAD_FAILED: ' + (item && item.state === 'in_progress' ? 'still downloading after ' + timeoutMs + ' ms' : (item && item.error) || 'the download did not finish'));
  return {path: item.filename, state: 'complete', downloadId: item.downloadId, url: item.url, bytes: item.bytesReceived};
}
// Caught before the step's own checks, which would only say the URL is invalid.
function __refuseFileUrl(url) {
  if (/^\\s*file:/i.test(String(url))) throw Error("URL_NOT_ALLOWED: file URLs can't be opened; put the file in the workspace (artifact(name, data)) and use page.upload");
}
function __originOf(url) { try { return new URL(url).origin; } catch { return ''; } }
// The same page for openTab's reuse: the URL without its fragment or a trailing slash.
function __sameOpenUrl(a, b) { var bare = (u) => String(u || '').split('#')[0].replace(/[/]$/, ''); return bare(a) === bare(b); }
// The tab this chat already has on that page. A different page on the site is its own tab:
// navigating the working tab would drop the page it held (and keep its per-tab session).
function __openedFor(url) {
  var direct = __opened.get(url);
  if (direct) return direct;
  for (const [key, target] of __opened) if (__sameOpenUrl(key, url)) return target;
  return undefined;
}
var __openingOrigin = new Map();
// Host-wide calls (cookies, network store, scheduler): the working tab, else a usable listed one (active first, never made working).
async function __hostTarget() {
  if (__lastTarget) return __lastTarget;
  var listed = (await browser.tabs().catch(() => [])).filter((tab) => tab?.target && !tab.heldByOther);
  var tab = listed.find((item) => item.active) || listed[0];
  if (tab) return tab.target; else throw Error('NO_TAB: open or attach a tab first (browser.openTab / bu.use)');
}
function __netFilter(value) {
  if (value === undefined || value === null) return {};
  return typeof value === 'string' ? {match: value} : value;
}
// Several profiles and no tab named: the profile whose window the user last focused (its active tab).
// Throws only when no connected profile has the focused window.
async function __focusedProfile(clients) {
  var tabs = await browser.tabs();
  var focused = tabs.find(tab => tab.active && tab.windowId === __focusedWindowId && clients.includes(tab.target && tab.target.clientInstanceId));
  if (!focused) throw Error('Multiple browser profiles are connected; choose clientInstanceId from browser.tabs()');
  return focused.target.clientInstanceId;
}`;
