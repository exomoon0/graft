// The page object and the browser surface around it: tabs, navigation, rules, network,
// readiness, sessions and emulation. Evaluated in the same sandbox realm as code-api.ts.
import { locatorShorthandSource } from "./locator-shorthand.js";
export const browserFastApi = `
${locatorShorthandSource}
var __states = new Map(), __tabs = new Map(), __seen = new Map(), __dirty = new Map(), __valueOnly = new Map(), __opened = new Map(), __busy = new Set(), __keptTabs = new Set(), __closedTabs = new Map(), __focusedWindowId, __attachedTarget, __lastTarget;
var __labels = new Map();
var __key = target => JSON.stringify(target);
// One entry per tabId: a new run or incarnation of the same id replaces the old one.
function __putTab(tab) {
  var key = __key(tab.target);
  for (var [old, entry] of __tabs) if (old !== key && entry.target && entry.target.tabId === tab.target.tabId) __tabs.delete(old);
  __closedTabs.delete(tab.target.tabId);
  if (__lastTarget && typeof __lastTarget === 'object' && __lastTarget.tabId === tab.target.tabId) __lastTarget = tab.target;
  __tabs.set(key, tab);
}
// Steps are checked against a target key. Agents pass the id, label, or listed tab they were shown,
// so every call resolves that to the key before it is sent. Direct calls (saved reads) too.
var __hostCall = __call;
var __binding = 0;
// The requests whose target is nested one level down instead of on the request itself.
var __targetCalls = ['signIn', 'saveAccount', 'fillCode', 'fillProfile', 'newPassword', 'verifyLink', 'handoff', 'media', 'quiet'];
// One binder for every request: a tab id, a p1 label, a listed tab, a page, or a target key.
async function __bindRequest(request) {
  if (!request || typeof request !== 'object') return request;
  var bound = request;
  if (request.target != null) {
    var target = await __boundTarget(request.target);
    if (target !== request.target) bound = {...bound, target};
  }
  for (var key of __targetCalls) {
    var call = bound[key];
    if (!call || typeof call !== 'object' || call.target == null) continue;
    var nested = await __boundTarget(call.target);
    if (nested !== call.target) bound = {...bound, [key]: {...call, target: nested}};
  }
  return bound;
}
__call = async function (request) {
  return __hostCall(await __bindRequest(request));
};
// The last navigation failure per tab: page.lastError = { code, url, stage, message, at }.
var __lastErrors = new Map();
function __noteNavError(target, url, stage, error) {
  var message = String(error && error.message || error);
  __lastErrors.set(__key(target), { code: message.split(':')[0] || 'NAVIGATION_FAILED', url: String(url || ''), stage, message, at: new Date().toISOString() });
}
// A navigation that timed out before it left the page it started on did not happen: the tab still
// shows the old page, so reading it would read the wrong site. That is a TIMEOUT, not a result.
function __throwIfStuck(result, destination) {
  var data = result && result.data;
  if (!data || !data.timedOut || !/^still showing /.test(String(data.note || ''))) return;
  var showing = String(data.url || '');
  if (showing && showing.split('#')[0] === String(destination).split('#')[0]) return;
  throw new Error('TIMEOUT: ' + String(destination) + ' did not load in time; the tab still shows ' + showing + '. Retry with a longer timeout, or check the site');
}
// The HTTP status the tab's main document was served with; null when unknown (a file, an error page).
async function __mainStatus(target) {
  var status = await browser.page(target).status().catch(() => null);
  return typeof status === 'number' && status > 0 ? status : null;
}
// A bare tab id from browser.tabs() or a step line stands for that tab's full target.
// Printed tabs show what an agent reads (id, title, url, active); the rest stays usable but
// leaves printouts and JSON, so listing many tabs costs little context.
function __compactTab(tab) {
  var entry = {id: tab.target.tabId, title: tab.title, url: tab.url, active: tab.active};
  if (typeof tab.mine === 'boolean') entry.mine = tab.mine;
  if (typeof tab.label === 'string') entry.label = tab.label;
  if (typeof tab.control === 'string') entry.control = tab.control;
  if (tab.graftUi === true) entry.graftUi = true;
  for (var [key, value] of Object.entries({...tab, tabId: tab.target.tabId}))
    if (!(key in entry)) Object.defineProperty(entry, key, {value, enumerable: false});
  return entry;
}
// openTab returns a page (so page.title() and page.url() keep working) with the tab it used
// exposed as id, tab and reused; navigation is "ok", or "failed" with the page's reason.
function __openResult(tab, reused, failedReason) {
  var page = browser.page(tab.target);
  var id = tab.target.tabId;
  return new Proxy(page, {
    get: (object, key) => {
      if (key === 'id') return id;
      if (key === 'reused') return reused === true;
      if (key === 'navigation') return failedReason === undefined ? 'ok' : 'failed';
      if (key === 'reason') return failedReason;
      return object[key];
    },
  });
}
function __listedTab(entry) {
  var page;
  // Built on first use without changing the current page (browser.page sets __lastTarget).
  var asPage = () => {
    if (page) return page;
    var current = __lastTarget;
    page = browser.page(entry.target);
    __lastTarget = current;
    return page;
  };
  var plain = new Set(['then', 'toJSON', 'constructor', 'inspect', 'peek']);
  return new Proxy(entry, {
    get: (object, key) => key in object || typeof key === 'symbol' || plain.has(key) ? object[key] : asPage()[key],
  });
}
function __isTargetKey(value) {
  // Every id must be a UUID: a key with a stale or malformed id is re-bound from its tabId instead of sent raw.
  return !!value && typeof value === 'object' && __uuid(value.clientInstanceId) && __uuid(value.browserRunId) && __uuid(value.tabIncarnation) && typeof value.tabId === 'number';
}
function __uuid(value) {
  // The protocol schema (zod uuid()) also accepts the nil and max UUIDs; a target carrying one
  // passes every engine and daemon check, so it must pass here too or bu.use reports a live
  // tab as TARGET_LOST.
  return typeof value === 'string' && /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i.test(value);
}
// Sync bind when this session has already listed or opened the tab. page() stays synchronous.
function __targetNow(target) {
  if (target == null || __isTargetKey(target)) return target;
  if (typeof target === 'object' && target.target && __isTargetKey(target.target)) return target.target;
  var id = __tabId(target);
  if (id !== undefined) {
    var found = [...__tabs.values()].find(tab => tab.target && tab.target.tabId === id);
    if (found) return found.target;
  }
  if (typeof target === 'string' && /^p\\d{1,3}$/.test(target) && __labels.get(target)) return __labels.get(target);
  return target;
}
// A tab id, a session label (p1), a listed tab, or a page. Already-bound keys pass through.
async function __boundTarget(target) {
  if (target == null || __isTargetKey(target)) return target;
  if (__binding) return target;
  __binding++;
  try {
    if (typeof target === 'string') {
      var text = target.trim();
      if (/^[0-9]+$/.test(text)) return await __tabTarget(Number(text));
      if (!/^p\\d{1,3}$/.test(text)) return target;
      return await __labelTarget(text);
    }
    if (typeof target === 'number') return await __tabTarget(target);
    if (typeof target === 'object') {
      if (target.target) return await __tabTarget(target);
      var id = __tabId(target);
      if (id !== undefined) return await __tabTarget(id);
    }
    return target;
  } finally { __binding--; }
}
async function __tabTarget(target) {
  // A tab id, a tab from browser.tabs(), a page, or a target itself.
  if (typeof target === 'string' && /^[0-9]+$/.test(target.trim())) target = Number(target);
  if (target && typeof target === 'object' && target.target) return __isTargetKey(target.target) || typeof target.target.tabId !== 'number' ? target.target : __tabTarget(target.target.tabId);
  if (typeof target !== 'number') return target;
  if (__closedTabs.has(target)) {
    var closed = __closedTabs.get(target);
    throw Error('CLOSED_BY_YOU: tab ' + target + (closed.url ? ' (' + closed.url + ')' : '') + ' was closed by you');
  }
  var find = (validOnly) => [...__tabs.values()].find(tab => tab.target.tabId === target && (!validOnly || __isTargetKey(tab.target)));
  // A cached entry whose target is not a valid key is stale, never the answer: list again and
  // take the live target for this tab id instead of handing the malformed one back.
  var tab = find(true);
  if (!tab) { await browser.tabs(); tab = find(true) || find(false); }
  if (!tab) throw Error('TARGET_LOST: tab ' + target + ' is not open (closed, or never opened); browser.tabs() lists live tabs');
  return tab.target;
}
// A label (p2) stands for a tab whose id may have changed; the engine re-binds it by URL.
async function __labelTarget(label) {
  var known = __labels.get(label);
  if (known && __tabs.get(__key(known))) return known;
  var host = __isTargetKey(__lastTarget) ? __lastTarget : [...__tabs.values()][0]?.target;
  if (!__isTargetKey(host)) {
    await browser.tabs();
    known = __labels.get(label);
    if (known && __tabs.get(__key(known))) return known;
    host = [...__tabs.values()][0]?.target;
  }
  if (!__isTargetKey(host)) throw Error('NO_TAB: open or attach a tab first (browser.openTab / bu.use)');
  var found = (await __step({op:'session', target: host, action:'resolve', label: String(label)})).data;
  __labels.set(found.label || String(label), found.tab.target);
  __putTab(found.tab);
  return found.tab.target;
}
function __clamp(value, min, max) { return Math.min(max, Math.max(min, Math.round(Number(value)) || min)); }
function __sleep(ms) { return new Promise((done) => setTimeout(done, Math.min(30000, Math.max(0, Number(ms) || 0)))); }
// A browser.fetch failure that named its kind and host (see native-browser-fetch): the message
// stays readable and kind, host and networkBlock are fields an agent can branch on.
function __fetchFailure(error) {
  var text = String(error && error.message || error);
  var found = /\\[fetch kind=([a-z-]+) host=([^ \\]]*)([^\\]]*)\\]/.exec(text);
  if (!found) return error;
  var fields = {};
  for (var pair of found[3].trim().split(/\\s+/)) {
    var at = pair.indexOf('=');
    if (at > 0) fields[pair.slice(0, at)] = pair.slice(at + 1);
  }
  var failure = Error(text.replace(found[0], '').trim());
  failure.kind = found[1];
  failure.host = found[2];
  if (fields.networkBlock) failure.networkBlock = fields.networkBlock === 'true';
  if (fields.detail) failure.detail = fields.detail;
  return failure;
}
function __absoluteUrl(url, target) {
  url = String(url);
  try { return new URL(url).href; } catch {}
  var base = __tabs.get(__key(target))?.url;
  try { return new URL(url, base).href; } catch { return url; }
}
// Playwright-style timeouts longer than the engine's cap keep polling in capped steps until the deadline.
async function __untilDeadline(totalMs, run) {
  var deadline = Date.now() + Math.min(120000, Math.max(100, Number(totalMs) || 5000)), last;
  do {
    var chunk = Math.min(8000, Math.max(100, deadline - Date.now()));
    try { return await run(chunk); }
    catch (error) { if (!/TIMEOUT/.test(String(error && error.message))) throw error; last = error; }
  } while (Date.now() < deadline - 100);
  throw last;
}
function __waitSelector(target, selector, options) {
  if (typeof options === 'number') options = {timeout: options};
  else if (typeof options === 'string') options = {state: options};
  var state = {detached: 'hidden', attached: 'attached', visible: 'visible', hidden: 'hidden', editable: 'editable'}[options.state] || 'visible';
  return __untilDeadline(options.timeoutMs ?? options.timeout ?? 5000, (timeoutMs) => __step({op:'wait', target, selector: String(selector), state, timeoutMs}));
}
function __waitInput(fn, options) {
  if (fn && typeof fn === 'object') {
    if (fn.time == null && fn.timeoutMs == null && fn.timeout == null) throw Error('INVALID_INPUT: page.waitFor takes a function, a condition string, a number of milliseconds, or {time: seconds}. An object is not page code.');
    options = fn;
    fn = undefined;
  } else if (typeof fn === 'number') { options = fn; fn = undefined; }
  var ms;
  if (typeof options === 'number') ms = options;
  else if (options && options.time != null && options.timeoutMs == null && options.timeout == null) {
    var n = Number(options.time);
    ms = n <= 120 ? Math.round(n * 1000) : Math.round(n);
  } else if (options) ms = options.timeoutMs != null ? options.timeoutMs : options.timeout;
  if (ms == null || !isFinite(ms)) ms = fn == null && options && options.time != null ? NaN : 5000;
  if (!isFinite(ms)) throw Error('INVALID_INPUT: page.waitFor time must be a number of seconds (up to 120) or milliseconds.');
  if (fn == null) return {sleep: ms};
  if (typeof fn === 'function') return {expression: '(' + fn.toString() + ')()', timeoutMs: ms};
  if (typeof fn === 'string') return {expression: fn, timeoutMs: ms};
  throw Error('INVALID_INPUT: page.waitFor takes a function, a condition string, a number of milliseconds, or {time: seconds}. An object is not page code.');
}
function __waitCondition(target, expression, timeout) {
  return __untilDeadline(timeout, (timeoutMs) => __step({op:'waitFor', target, expression, timeoutMs}));
}
// Page-side helpers (recording, media) run in an isolated world: the page cannot see their
// variables, and they still see the page's DOM and events. One context per tab, remade after a
// navigation drops it.
var __worlds = new Map();
// A frame that navigates between making the world and running in it drops the context ("Cannot
// find context with specified id"): make another and run again, twice at most, after a short
// pause. An exception thrown by the helper itself is the answer, not a reason to retry.
var __CONTEXT_GONE = /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed|NO_FRAME|NO_CONTEXT/i;
async function __isolatedEval(target, expression) {
  var key = __key(target);
  for (var attempt = 0; ; attempt++) {
    var reply;
    try {
      var contextId = __worlds.get(key);
      if (!contextId) {
        var tree = (await __step({op:'cdp', target, method:'Page.getFrameTree', params:{}}, true)).data.value;
        var frame = tree && tree.frameTree && tree.frameTree.frame;
        if (!frame || !frame.id) throw Error('NO_FRAME');
        var made = (await __step({op:'cdp', target, method:'Page.createIsolatedWorld', params:{frameId: frame.id, worldName: ''}}, true)).data.value;
        contextId = made && made.executionContextId;
        if (!contextId) throw Error('NO_CONTEXT');
        __worlds.set(key, contextId);
      }
      reply = (await __step({op:'cdp', target, method:'Runtime.evaluate', params:{expression, contextId, returnByValue:true, awaitPromise:true}}, true)).data.value;
    } catch (error) {
      __worlds.delete(key);
      if (attempt >= 2 || !__CONTEXT_GONE.test(String(error && error.message || error))) throw error;
      await __sleep(60 * (attempt + 1));
      continue;
    }
    if (reply && reply.exceptionDetails)
      throw Error(reply.exceptionDetails.exception && reply.exceptionDetails.exception.description || reply.exceptionDetails.text || 'HELPER_FAILED');
    return reply && reply.result ? reply.result.value : undefined;
  }
}
// Our helpers that must run in the page's own world lose their names first: a page that wraps
// fetch or a DOM method and reads new Error().stack then sees "<anonymous>", never "__readX".
// Only a function expression at the start of the call or passed as an argument is renamed; a
// declaration inside a body keeps its name (it runs inside an anonymous one).
function __anonymous(expression) {
  return typeof expression === 'string' ? expression.replace(/(^|[(,]\\s*)function\\s+[\\w$]+\\s*\\(/g, '$1function (') : expression;
}
// What the page itself can check about being driven. Never patches anything: it only reads.
function __stealthProbe() {
  var globals = Object.getOwnPropertyNames(window).filter((name) => /^(__graft|__browserkit|__ux|browserkit-)/.test(name));
  // Anything a page scan could tie to us: an id, a class or an attribute name that says graft,
  // browserkit, aeon or ux-overlay. Our own overlay carries one unbranded marker and is not this.
  var branded = /graft|browserkit|aeon|ux-overlay|uxb-overlay/i;
  var overlays = [...document.querySelectorAll('*')].filter((node) => branded.test(node.id || '') || branded.test(String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className || '')) || [...node.attributes].some((attr) => branded.test(attr.name))).slice(0, 20).map((node) => node.id ? '#' + node.id : node.tagName.toLowerCase());
  var wrapped = [], leaks = [];
  var native = /\\{\\s*\\[native code\\]\\s*\\}/;
  var functions = [['window.open', window.open], ['window.confirm', window.confirm], ['window.prompt', window.prompt], ['window.alert', window.alert], ['HTMLMediaElement.play', HTMLMediaElement.prototype.play]];
  for (var pair of functions) {
    var fn = pair[1];
    if (typeof fn !== 'function') continue;
    if (!native.test(Function.prototype.toString.call(fn))) wrapped.push(pair[0]);
    if (Object.getOwnPropertyNames(fn).includes('toString')) leaks.push(pair[0] + ' has its own toString');
    for (var sym of Object.getOwnPropertySymbols(fn)) leaks.push(pair[0] + ' has ' + String(sym));
  }
  for (var symbol of Object.getOwnPropertySymbols(window)) {
    var name = Symbol.keyFor(symbol) || String(symbol);
    if (/browserkit|graft/i.test(name)) leaks.push('window has ' + name);
  }
  var geolocationShim = false;
  try { geolocationShim = !native.test(Function.prototype.toString.call(navigator.geolocation.getCurrentPosition)); } catch {}
  return {webdriver: navigator.webdriver === true, globals, overlays, wrapped, geolocationShim, leaks};
}
function __beginCell() { __speedBegin(); __dirty.clear(); __valueOnly.clear(); __hasDelivered=false; __deliveryValue=undefined; if (globalThis.__readCounts) globalThis.__readCounts.clear(); if (typeof __shotPaths !== 'undefined') __shotPaths.length = 0; }
// A batch's direct value set (a native select) is still a value-only change.
function __markValueOnly(target) { var key = __key(target); if (!__dirty.has(key)) __valueOnly.set(key, target); __dirty.set(key, target); }
// Page-side: the text the user selected, unless it sits in a field (the agent's own typing selects
// field contents).
function __pageSelection() {
  var selection = getSelection(), text = selection ? String(selection).trim() : '';
  var node = selection && selection.anchorNode;
  var element = node && (node.nodeType === 1 ? node : node.parentElement);
  if (!text || (element && element.closest('input, textarea, [contenteditable=""], [contenteditable="true"]'))) return '';
  return text.slice(0, 500);
}
function __logDialogWarn(result) {
  var bag = [(result && result.note) || '', (result && result.data && result.data.dialogWarn) || ''].join('\\n');
  for (var line of bag.split('\\n')) {
    var at = line.indexOf('[warn]');
    if (at >= 0) console.log(line.slice(at));
  }
}
async function __visibleText(target) {
  if (!target) return '';
  try {
    var text = await __isolatedEval(target, '(function () { var body = document.body; return body && body.innerText ? body.innerText.slice(0, 6000) : ""; })()');
    return typeof text === 'string' ? text : '';
  } catch (error) { return ''; }
}
async function __harvestRows(target, name) {
  var hit = await __call({network: 'harvest', target: target, name: String(name), visible: await __visibleText(target)});
  return {name: (hit && hit.name) || String(name), count: (hit && hit.count) || 0, rows: (hit && hit.rows) || []};
}
async function __harvestFooter(target) {
  if (!target) return;
  var hit = await __call({network: 'harvest', target: target, footer: true, visible: await __visibleText(target)});
  if (hit && hit.line) console.log(hit.line);
}
async function __step(step, readOnly = false) {
  var startedAt = Date.now();
  // Bind before the closed-tab check, the dirty set, and the call, so a thrown evaluate cannot
  // leave a raw tab id for the post-cell observation.
  if (step && step.target != null) {
    var bound = await __boundTarget(step.target);
    if (bound !== step.target) step = {...step, target: bound};
  }
  // {human: true} on an action asks for human-paced pointer and keys in this tab from now on,
  // the same switch a seen challenge flips.
  if (step && step.human) {
    var {human: __human, ...__rest} = step;
    step = __rest;
    if (step.target) await __call({humanInput: {target: step.target}}).catch(() => {});
  }
  if (step.target && __closedTabs.has(step.target.tabId)) {
    var closed = __closedTabs.get(step.target.tabId);
    var note = 'closed by you (tab ' + step.target.tabId + (closed.url ? ', ' + closed.url : '') + ')';
    console.log('[closed] ' + note + '; no ' + step.op + ' ran');
    return {kind:'closed', target:step.target, url:closed.url, note};
  }
  if (step.target) __lastTarget = step.target;
  var action = ['click','hold','fill','press','scroll','navigate','evaluate','cdp','upload','pointer','keys','reconnect'].includes(step.op);
  if(step.op==='frames' && ['click','fill','cdp'].includes(step.action))action=true;
  if (readOnly) {
    action=false;
    // Internal CDP (an isolated world, a frame tree) is not a step the agent took.
    step = {...step, internal: true};
  }
  var actionKey = step.target && __key(step.target);
  var wasDirty = actionKey && __dirty.has(actionKey);
  if (action) {
    __dirty.set(actionKey, step.target);
    // A fill (or a select's own value set) changes only the control's value, which its readback
    // already confirmed; it does not owe the cell a whole new page observation.
    var valueOnly = step.op === 'fill' || (step.op === 'frames' && step.action === 'fill');
    if (valueOnly && !wasDirty) __valueOnly.set(actionKey, step.target);
    else if (!valueOnly) __valueOnly.delete(actionKey);
  }
  if (step.target) await __learnOn(step.target, action ? step : undefined);
  var before = step.target && __tabs.get(__key(step.target))?.url;
  var result = await __pastConsent(step, () => __call(step));
  __logDialogWarn(result);
  // An evaluate that only read the page leaves it clean: no final observation, no log line.
  if (step.op === 'evaluate' && result.data && result.data.changed === false) {
    if (!wasDirty) __dirty.delete(__key(step.target));
    action = false;
  }
  if (result.url && step.target && __tabs.has(__key(step.target))) __tabs.set(__key(step.target), {...__tabs.get(__key(step.target)), url: result.url});
  if (result.kind === 'tab') { __lastTarget = result.tab.target; __putTab(result.tab); if (result.tab.label) __labels.set(result.tab.label, result.tab.target); await __learnOn(__lastTarget); }
  if (result.kind === 'tabs') {
    if (step.op === 'listTabs' && !step.query && !step.mine) { var live = new Set(result.tabs.map(tab => __key(tab.target))); for (var old of [...__tabs.keys()]) if (!live.has(old)) __tabs.delete(old); }
    for (var tab of result.tabs) { __putTab(tab); if (tab.label) __labels.set(tab.label, tab.target); }
  }
  var observation = result.kind === 'semantic' ? result : result.observation;
  if (observation) {
    // A lookup read resolves a locator on the engine's behalf; it never replaces the agent's
    // numbered state (and its refs), so the ids the agent holds stay current.
    if (!step.lookup) __states.set(__key(step.target), observation);
    if (!step.lookup) __dirty.delete(__key(step.target));
  }
  if (action) {
    var moved = before && result.url && before.split('#')[0] !== result.url.split('#')[0] && ['click','hold','fill','press'].includes(step.op);
    console.log('[ok] ' + step.op + (result.outcome ? ' ' + result.outcome : '') + (result.url ? ' -> ' + result.url : '') + (moved ? ' (page changed from ' + before + ')' : '') +
      (result.data && result.data.settle ? ' (' + result.data.settle.why + ')' : '') + ' ' + (Date.now() - startedAt) + ' ms' + (result.note ? ' - ' + result.note : '') + (result.next ? ' Next: ' + result.next : ''));
  }
  if (action && step.target) __noteActed(step.target);
  if (step.target) __speedNote(result.url || before || (__tabs.get(__key(step.target)) || {}).url, action);
  else if (result.kind === 'tab') __speedNote(result.tab && result.tab.url, false);
  if (action && step.op !== 'observe' && step.target) { try { await __autoAfter(step.target, step); } catch {} }
  return result;
}
function __element(target, element) {
  element = __tabRef(target, element);
  if (element && typeof element === 'object' && !element.kind) {
    if (typeof element.text === 'string') return {kind:'query',by:'text',value:element.text};
    if (typeof element.ref === 'string' && typeof element.snapshotId === 'string') return {kind:'ref',ref:element.ref,snapshotId:element.snapshotId};
    throw Error('INVALID_ELEMENT: use page.getByText(text).click(), page.locator(css).click(), page.getByRole(role, {name}).click(), page.click({role, name}), an observed id, or a target with kind');
  }
  if (typeof element !== 'number' && typeof element !== 'string') return element;
  // A string that is not an observed id is a locator shorthand or CSS selector.
  var looksLikeId = typeof element === 'number' || /^(\\d+|e\\d+|f\\d+:e\\d+|[a-z]\\d+)$/i.test(element);
  if (!looksLikeId) return __parseSelector(element).spec;
  var state = __states.get(__key(target));
  if (!state) throw Error('STALE_REF: id ' + JSON.stringify(String(element)) + ' was used before this page was read; call bu.state() first');
  var node = state.nodes.find(n => n.backendNodeId === element || n.ref === element || (typeof element === "string" && n.backendNodeId === Number(element)));
  if (!node) throw Error('STALE_REF: id ' + JSON.stringify(String(element)) + ' is from an older page state and is absent from the latest read; call bu.state() again');
  return node.backendNodeId && !node.frame ? {kind:'backend',backendNodeId:node.backendNodeId,documentEpoch:state.documentEpoch,
      ...(node.role ? {role:String(node.role)} : {}), ...(node.name != null ? {name:String(node.name)} : {})}
    : {kind:'ref',snapshotId:state.snapshotId,ref:node.ref};
}
// XPath and filtered shorthands cannot travel in the engine's element schema; use a page-side
// locator (the indexed path) instead.
function __locatorFor(target, element) {
  element = __tabRef(target, element);
  if (typeof element !== 'string') return null;
  var parsed = __parseSelector(element);
  return parsed.spec.by === 'xpath' || parsed.index !== undefined || parsed.spec.filters || parsed.spec.scopeSpec
    ? __locator(target, parsed.spec, parsed.index === undefined ? 0 : parsed.index)
    : null;
}
// Many controls with the same role and name (YouTube's 40 "Action menu" buttons) print as one
// line with all their ids, instead of 40 near-identical lines.
function __repeats(nodes) {
  var groups = new Map();
  for (var n of nodes) {
    if (['heading','statictext','paragraph'].includes(n.role.toLowerCase()) || n.value !== undefined) continue;
    var group = n.role + '|' + n.name;
    groups.set(group, (groups.get(group) || []).concat([n.backendNodeId || n.ref]));
  }
  return new Map([...groups].filter(([, ids]) => ids.length > 4));
}
// delta: the observation that ends a cell. On the same document it prints only what changed.
function __formatState(state, max = 3000, delta = false) {
  if (state.diff) {
    var d = state.diff;
    return [
      state.url,
      'diff reset=' + Boolean(d.reset) + ' added=' + d.added.length + ' removed=' + d.removed.length + ' changed=' + d.changed.length + ' unchanged=' + d.unchanged,
      d.added.length ? 'added: ' + d.added.join(',') : '',
      d.removed.length ? 'removed: ' + d.removed.join(',') : '',
      d.changed.length ? 'changed: ' + d.changed.join(',') : '',
    ].filter(Boolean).join('\\n');
  }
  if (typeof state.view === 'string' && state.view) return state.view;
  var key = __key(state.target) + ':' + state.documentEpoch;
  var previous = __seen.get(key) || new Map(), next = new Map();
  var lines = [state.url], repeats = __repeats(state.nodes), printed = new Set(), unchanged = 0;
  delta = delta && previous.size > 0;
  for (var n of state.nodes) {
    if (n.role.toLowerCase() === 'heading') {lines.push('## '+n.name);continue;}
    if (['statictext','paragraph'].includes(n.role.toLowerCase())) {lines.push(n.name);continue;}
    var text = (n.frame || !n.backendNodeId ? '[' + n.ref + '] ' : '[' + n.backendNodeId + '] ') + n.role + ' ' + JSON.stringify(n.name);
    if (n.value !== undefined) text += ' = ' + JSON.stringify(n.value);
    for (var prop of ['disabled','checked','focused','expanded','selected','pressed','mixed'])
      if (n[prop] !== undefined) text += ' ' + prop + '=' + n[prop];
    var id = n.frame || !n.backendNodeId ? n.ref : n.backendNodeId;
    var changed = previous.size && previous.get(id) !== text;
    next.set(id,text);
    var group = repeats.get(n.role + '|' + n.name);
    if (group && !changed) {
      if (printed.has(group)) continue;
      printed.add(group);
      text = '[' + group.join(',') + '] ' + n.role + ' ' + JSON.stringify(n.name) + ' x' + group.length;
    }
    if (delta && !changed) { unchanged++; continue; }
    if (changed) text = '* ' + text;
    lines.push(text);
  }
  if (delta) {
    lines.push(unchanged ? '[' + unchanged + ' unchanged lines hidden; bu.state() shows the whole page]' : '');
    __seen.set(key,next);
    var short = lines.filter(Boolean).join('\\n');
    return short.length > max ? short.slice(0, max) + '\\n[... clipped; bu.state() for more]' : short;
  }
  __seen.set(key,next);
  while (__seen.size > 32) __seen.delete(__seen.keys().next().value);
  if (state.text) {
    var labels = new Set(state.nodes.map(n=>n.name));
    lines.push(state.text.split('\\n').filter(line=>!labels.has(line)).join('\\n'));
  }
  if (state.truncated) lines.push('[observation truncated; use a focused snapshot or page.evaluate]');
  var text = lines.join('\\n');
  max = Math.min(30000, Math.max(500, max));
  if (text.length > max) text = text.slice(0, Math.floor(max * .8)) + '\\n[... clipped; bu.state({max:30000}) for more]\\n' + text.slice(-Math.floor(max * .2));
  return text;
}
// Until a tab exists, page.goto(url) opens the chat's working tab; other calls explain what to do.
function __lazyPage() {
  return new Proxy({}, {get: (_, key) => typeof key === 'symbol' || key === 'then' ? undefined : async (...args) => {
    if (key === 'goto' || key === 'navigate') {
      var tab = await browser.openTab(String(args[0]));
      return {opened: true, url: String(await tab.url())};
    }
    throw Error('INVALID_TARGET: no page is open yet: start with await page.goto(url) (or browser.openTab(url)).');
  }});
}
Object.defineProperty(globalThis,'page',{value:__lazyPage(),writable:true,configurable:true});
function __bindPage(bound) {
  try { page = bound; } catch (error) { globalThis.page = bound; }
  globalThis.page = bound;
  return bound;
}
function __useTarget(target) {
  var resolved = target;
  if (typeof resolved === 'string' && /^[0-9]+$/.test(resolved.trim())) resolved = Number(resolved.trim());
  if (resolved && typeof resolved === 'object' && !__isTargetKey(resolved)) resolved = resolved.target || resolved;
  var now = __targetNow(resolved);
  return __isTargetKey(now) ? now : resolved;
}
async function __useLater(target) {
  var resolved = await __boundTarget(__useTarget(target));
  if (!__isTargetKey(resolved)) {
    var id = __tabId(target);
    if (id !== undefined) resolved = await __tabTarget(id);
  }
  if (!__isTargetKey(resolved)) throw Error('TARGET_LOST: bu.use takes a tab, a tab id or a session label (p1, p2…)');
  var entry = __tabs.get(__key(resolved));
  if (!entry && __attachedTarget && __key(resolved) === __key(__attachedTarget))
    entry = {target: resolved, url:'', title:''};
  if (!entry) {
    await browser.tabs();
    entry = __tabs.get(__key(resolved));
  }
  if (!entry) throw Error('TARGET_LOST: tab ' + (resolved.tabId ?? '?') + ' is not open; browser.tabs() lists live tabs, browser.attachTab(tab) attaches one');
  __lastTarget = resolved;
  return __bindPage(browser.page(resolved));
}
var __progressAt = 0;
var bu = Object.freeze({
  // Long jobs run in one cell and report as they go: bu.progress(47, 77, 'Removing') shows
  // "Removing 47/77" to the user while the cell runs. At most a few updates a second are sent.
  progress: (done, total, label) => {
    var now = Date.now();
    if (now - __progressAt < 400 && done !== total && done !== 0) return;
    __progressAt = now;
    __call({progress: {done: Number(done), total: total == null ? undefined : Number(total), label: label == null ? undefined : String(label)}}).catch(() => {});
  },
  // Sync when the tab is already known, so bu.use(tab) binds page before the next line.
  // A tab that still has to be listed is looked up, and the returned promise is the page.
  use: (target) => {
    var resolved = __useTarget(target);
    if (__isTargetKey(resolved)) {
      var entry = __tabs.get(__key(resolved));
      if (!entry && __attachedTarget && __key(resolved) === __key(__attachedTarget))
        entry = {target: resolved, url:'', title:''};
      if (entry) {
        __lastTarget = resolved;
        return __bindPage(browser.page(resolved));
      }
    }
    return __useLater(target);
  },
  // The overlay that covers the page: the short name TARGET_BLOCKED gives for page.overlays.dismiss().
  clear: (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    return browser.page(target).overlays.dismiss(options);
  },
  // Hands the tab back to the user so the tidy-up never closes it (page.keep() for the last tab).
  keepTab: (tab) => {
    var target = tab === undefined || tab === null ? __lastTarget : __useTarget(tab);
    if (!__isTargetKey(target)) throw Error('INVALID_TARGET: keepTab(tab) needs a tab from browser.tabs() or bu.use(tab) first');
    return browser.page(target).keep();
  },
  state: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var snapshot = Object.assign({}, options);
    delete snapshot.final; delete snapshot.max; delete snapshot.target;
    // Diff-on-reread is the default: a second read of the same scope returns only what changed.
    // {full: true} asks for the whole tree again.
    snapshot.pin = true;
    if (options.final) snapshot.delta = true;
    if (options.max !== undefined) snapshot.budget = options.max;
    var state = await browser.page(target).snapshot(snapshot);
    var text = __formatState(state, options.max, options.final);
    var loaded = await __autoLoadSkills(state.url);
    if (loaded) text = loaded + '\\n' + text;
    var challenge = await __challengeNote(target, state.url);
    if (challenge) text = challenge + String.fromCharCode(10) + text;
    // Text the user selected on the page ("the post I selected"); never a field's own selection.
    var picked = await browser.page(target).evaluate(__pageSelection).catch(() => '');
    if (picked) text = 'The user has selected: ' + JSON.stringify(picked) + String.fromCharCode(10) + text;
    // An engine lookup (resolving a locator) is not the agent reading: no printout.
    if (!snapshot.lookup) console.log(text);
    return text;
  },
  click: (id) => browser.page(__lastTarget).click(__element(__lastTarget, id)),
  hold: (id, options) => browser.page(__lastTarget).hold(__element(__lastTarget, id), options),
  type: async (id, text, options = {}) => {
    var target = __lastTarget;
    var element = __element(target, id);
    var result = await browser.page(target).fill(element, text, options);
    // Enter submits the search the way a person does. A field the page swapped out while typing
    // (an autocomplete re-render) still has focus, so the key goes to the focused element.
    if (options.enter) {
      try { result = await browser.page(target).press(element, 'Enter', {focus:false}); }
      catch (error) {
        if (!/TARGET_NOT_FOUND|STALE_REF|TARGET_LOST|TARGET_HIDDEN|TARGET_BLOCKED/.test(String(error && error.message))) throw error;
        result = await browser.page(target).keyboard('Enter');
      }
    }
    return result;
  },
  // {selector} points the cursor at the element; {start: true} registers the hand-off and
  // returns at once ({wait, cancel}), for a click that opens a prompt the page then blocks on.
  // {kind: 'cliff-edge', actionLabel} stops at a commitment (pay, send, submit, delete): the cursor
  // says so and the button names it. {kind: 'auth' | 'captcha'} says what is in the way. Without
  // kind it is the plain hand-off it always was.
  handoff: async (message, options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    if (options.kind !== undefined && !['auth', 'captcha', 'cliff-edge'].includes(options.kind))
      throw Error('INVALID_INPUT: bu.handoff kind must be one of auth, captcha, cliff-edge, not ' + JSON.stringify(options.kind));
    var meta = {...(options.kind ? {kind: options.kind} : {}), ...(options.actionLabel ? {actionLabel: String(options.actionLabel).slice(0, 40)} : {}), ...(options.order !== undefined ? {order: options.order} : {}), ...(options.expectedAccount ? {expectedAccount: String(options.expectedAccount).slice(0, 200)} : {}), ...(options.confirmation ? {confirmation: String(options.confirmation).slice(0, 300)} : {}), ...(Array.isArray(options.choices) ? {choices: options.choices} : {})};
    if (options.wait === true) return __handoffUntilClear(message, target, options);
    __handedOff = true;
    var spotlight = options.selector ? await browser.page(target).locator(options.selector).boundingBox().catch(() => null) : null;
    var request = {message: String(message ?? '').slice(0, 500), target, ...meta, ...(spotlight ? {spotlight} : {}), ...(options.field !== undefined ? {field: options.field} : {})};
    // {wait: false}: the same as {start: true}; the hand-off stays on the "Waiting on you" list
    // (graft attention, the side panel) until the user finishes it, and the cell goes on.
    if (options.start || options.wait === false) {
      var started = await __call({handoff: {...request, start: true}});
      if (started && typeof started === 'object' && started.blocked === true) return started;
      return Object.freeze({waiting: true, requestId: started && started.requestId, url: started && started.url, wait: () => bu.handoff(message, {target}), cancel: () => __call({handoff: {target, cancel: true}})});
    }
    var outcome = await __call({handoff: request});
    __states.delete(__key(target));
    if (outcome && typeof outcome === 'object' && outcome.blocked === true) return outcome;
    if (outcome === 'cancelled') throw Error('HANDOFF_CANCELLED: the user cancelled the hand-off');
    // An explicit choice returns the chosen label; a typed answer returns that text.
    if (outcome && typeof outcome === 'object' && typeof outcome.choice === 'string') return outcome.choice;
    return outcome && typeof outcome === 'object' && typeof outcome.answer === 'string' ? outcome.answer : 'done';
  },
  signIn: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var result = await __call({signIn: {target, ...(options.account ? {account: String(options.account)} : {}), ...(options.method ? {method: String(options.method)} : {}), ...(options.challenge ? {challenge: String(options.challenge)} : {}), ...(options.bringToFront === true ? {bringToFront: true} : {})}});
    __states.delete(__key(target));
    return result;
  },
  // "Continue with Google" with the Google account this Chrome profile is signed into; recorded
  // as a Google sign-in (no password).
  signInWithGoogle: async (options = {}) => bu.signIn({...options, method: 'google'}),
  // Records how this site signs the account in: 'password', 'email-otp', 'magic-link', 'google'
  // or 'phone-only'. No password is ever passed here.
  saveAccount: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    return __call({saveAccount: {target, method: options.method, account: options.account}});
  },
  // A code the site just sent to the user's Gmail or phone (Google Messages), typed and submitted.
  fillCode: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var result = await __call({fillCode: {target, ...(options.waitMs ? {waitMs: Number(options.waitMs)} : {})}});
    __states.delete(__key(target));
    return result;
  },
  // A strong new password made in the engine, typed into the sign-up form; saved after the submit.
  newPassword: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var result = await __call({newPassword: {target, ...(options.policy ? {policy: options.policy} : {}), ...(options.seed !== undefined ? {seed: String(options.seed)} : {}), ...(options.level !== undefined ? {level: Number(options.level)} : {})}});
    __states.delete(__key(target));
    return result;
  },
  // The verification link the site just mailed (read from the user's webmail), opened in the tab.
  openVerifyLink: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var result = await __call({verifyLink: {target, ...(options.waitMs ? {waitMs: Number(options.waitMs)} : {})}});
    __states.delete(__key(target));
    return result;
  },
  // Fills the form from the user's profile; returns field names only, never values.
  fillProfile: async (options = {}) => {
    var target = options.target || __lastTarget;
    if (!target) throw Error('Use bu.use(attachedTarget) or browser.page(target) first');
    var result = await __call({fillProfile: {target, ...(Array.isArray(options.fields) ? {fields: options.fields.map(String)} : {})}});
    __states.delete(__key(target));
    return result;
  },
  profile: Object.freeze({
    fields: async () => (await __call({profile: 'fields'})).fields,
    save: (values) => __call({profile: 'save', values}),
    remove: (name) => __call({profile: 'remove', name: String(name)}),
  }),
});
// Draws each interactive bu id on the page, captures, then removes the overlay.
async function __labeledScreenshot(target, options = {}) {
  if (!__states.get(__key(target))) await browser.page(target).snapshot({});
  var state = __states.get(__key(target));
  var skip = ['heading','statictext','paragraph','generic','none'];
  var labels = [];
  for (var n of state.nodes) {
    if (!n.backendNodeId || skip.includes(n.role.toLowerCase()) || labels.length >= 120) continue;
    try {
      var box = (await __call({op:'cdp',target,method:'DOM.getBoxModel',params:{backendNodeId:n.backendNodeId}})).data.value.model.border;
      labels.push([n.backendNodeId, Math.min(box[0],box[6]), Math.min(box[1],box[3])]);
    } catch {}
  }
  var draw = '(()=>{var KEY=Symbol.for("graft.own.labels");var old=globalThis[KEY];if(old)old.remove();var h=document.createElement("div");h.setAttribute("aria-hidden","true");h.style.cssText="position:fixed;inset:0;z-index:2147483646;pointer-events:none";for(var [id,x,y] of '+JSON.stringify(labels)+'){var b=document.createElement("b");b.textContent=id;b.style.cssText="position:fixed;left:"+Math.max(0,x)+"px;top:"+Math.max(0,y-14)+"px;font:600 11px/14px system-ui;padding:0 3px;background:#4f46e5;color:#fff;border-radius:3px;box-shadow:0 0 0 1px #fff";h.append(b)}document.documentElement.append(h);globalThis[KEY]=h})()';
  await __call({op:'evaluate',target,expression:draw,world:'isolated'});
  try { return await __step({op:'observe', target, kind:'screenshot', ...(options.fullSize === true ? {fullSize: true} : {})}); }
  finally { await __call({op:'evaluate',target,expression:'(()=>{var KEY=Symbol.for("graft.own.labels");var h=globalThis[KEY];if(h)h.remove();globalThis[KEY]=null})()',world:'isolated'}).catch(()=>{}); }
}
var __probeCache = new Map();
async function __fastProbe(target, url) {
  var key = __key(target) + '|' + String(url);
  var cached = __probeCache.get(key);
  if (cached && Date.now() - cached.at < 30000) return cached.text;
  var text = '';
  try {
    var data = await browser.page(target).data({summary: true});
    var sources = data && data.sources ? Object.keys(data.sources) : [];
    if (sources.length) {
      var parts = sources.slice(0, 4).map(function (name) {
        var value = data.sources[name] || {};
        return value.items != null ? name + ' ' + value.items + ' items' : name;
      });
      text = 'page.data() ' + parts.join(' · ');
      if (data.urlParams && data.urlParams.length) text += ' · url ' + data.urlParams.slice(0, 8).join(',');
    }
  } catch {}
  __probeCache.set(key, {at: Date.now(), text: text});
  return text;
}
// A promise that settles by until or rejects, so no after-cell step can hold the cell.
function __within(work, until) {
  return new Promise((resolve, reject) => {
    var timer = setTimeout(() => reject(Error('TIMEOUT')), Math.max(0, until - Date.now()));
    Promise.resolve(work).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
// The tabs a cell acted on (click, press, navigate...). Reads, listings and value-only fills owe
// no final observation.
function __actedTargets() {
  return [...__dirty.entries()].filter(([key]) => !__valueOnly.has(key)).map(([, target]) => target);
}
// After the cell: a short look at each tab it acted on, then the footers. All of it fits the
// realm's 1.8 s budget; a heavy page says so in one line instead of holding the next cell.
async function __finishCell() {
  __speedEnd();
  var acted = __actedTargets(), until = Date.now() + 1200;
  __dirty.clear();
  __valueOnly.clear();
  for (var target of acted) {
    if (Date.now() >= until) break;
    try { await __within(bu.state({target, final: true}), until); }
    catch (error) {
      var message = String(error && error.message || error);
      if (/^TIMEOUT/.test(message)) console.log('[note] final observation skipped: the page is slow to read; call bu.state() or page.glance() when you need it');
      else if (!/UNSUPPORTED/.test(message)) console.log('Final observation unavailable: ' + message);
    }
  }
  var rest = Date.now() + 500;
  await __within(__wallNote(), rest).catch(function () {});
  // Passive learning deletes the bodies it hands over. The [data] line has to read them first.
  if (__lastTarget) await __within(__harvestFooter(__lastTarget), rest).catch(function () {});
  await __within(__learnFromCell(), rest).catch(function () {});
  await __saveReads();
}
`;
