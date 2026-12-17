import {
  browserDragHelper,
  browserEmulationShims,
  browserFetchCompat,
  browserInputFieldHelpers,
  browserOverlayApi,
  browserTabIdHelper,
} from "./code-api-helpers.js";
import { SOFT_BLOCK_SOURCE } from "./portal-challenge.js";
import { browserConsoleApi } from "./code-api-console.js";
import { browserActionReceiptApi } from "./code-api-action-receipt.js";

export { browserFetchCompat };
// The browser_code page API, evaluated once in each chat's realm. Browser steps go through __call.
export const browserCodeApi = `
${browserEmulationShims}
${browserDragHelper}
${SOFT_BLOCK_SOURCE}
${browserConsoleApi}
${browserActionReceiptApi}
${browserOverlayApi}
${browserTabIdHelper}
// What the engine's strict step schema accepts of a locator; filters and regexes resolve in the page.
function __wire(element) {
  var keys = element.kind === 'locator' ? ['kind','role','name','exact','scope'] : element.kind === 'query' ? ['kind','by','value','exact','scope'] : null;
  if (!keys) return element;
  var out = {};
  for (var key of keys) if (element[key] !== undefined) out[key] = element[key];
  return out;
}
// Reading a whole page by hand (body innerText, outerHTML) is slower and loses what page.read
// gets (embedded data, lists, frames, Show more): say so once a minute, the call still runs.
var __readNudgedAt = 0;
var __readNudge = (fn) => {
  if (!/document[.](body|documentElement)[?]?[.](innerText|textContent|outerHTML|innerHTML)/.test(String(fn))) return;
  if (Date.now() - __readNudgedAt < 60000) return;
  __readNudgedAt = Date.now();
  console.log('[tip] page.read() reads the whole page in one call (text, embedded data, lists, frames, Show more), every tab at once with Promise.all; use it instead of document.body.innerText, and never slice a page across cells.');
};
var __pressKeys = ['Enter','Tab','Escape','Backspace','Delete','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Space'];
// Named keys go to the engine; any other key or chord is typed after clicking the element.
async function __press(target, element, key, options, locator) {
  key = String(key);
  key = {esc:'Escape',' ':'Space',enter:'Enter',numpadenter:'NumpadEnter',spacebar:'Space',space:'Space'}[key.toLowerCase()] || key;
  // Enter/Space activate the focused element themselves: never pre-click (double-toggle); the press step focuses engine-side. Indexed locators use __pressIndexed.
  if (key === 'Enter' || key === 'NumpadEnter' || key === 'Space' || (__pressKeys.includes(key) && locator === undefined))
    return __step({op:'press',target,element:__wire(element),key,...(options && options.focus === false ? {focus:false} : {})});
  if (locator) await locator.click(); else if (!(options && options.focus === false)) await browser.page(target).click(element);
  return browser.page(target).keyboard(key);
}
// Actions on a locator report what they touched and when: {box, tStart, tEnd} (box in CSS pixels of
// the viewport just before the action; times in epoch ms, the clock screencast frames use).
var __TIMED = ['click', 'hold', 'dblclick', 'fill', 'hover', 'check', 'uncheck', 'press', 'selectOption'];
function __timeActions(locator) {
  for (var name of __TIMED) {
    var action = locator[name];
    if (typeof action !== 'function') continue;
    locator[name] = ((run) => async (...args) => {
      var tStart = Date.now();
      var result = await run(...args), tEnd = Date.now();
      // The engine measured the box just before it sent the input; only an action that did not
      // report one pays a separate read.
      var box = result && typeof result === 'object' && !Array.isArray(result) && result.box
        ? result.box
        : await locator.boundingBox().catch(() => null);
      var timing = {box, tStart, tEnd};
      return result && typeof result === 'object' && !Array.isArray(result) ? {...result, ...timing} : {value: result, ...timing};
    })(action);
  }
  return locator;
}
${browserInputFieldHelpers}
function __locator(target, element, index) {
  var loc = Object.freeze(__timeActions(__extendLocator(target, element, {
    element,
    click: (options) => __viaState(target, element, (el) => __step(Object.assign({op:'click',target,element:__wire(el),observe:false}, __pointerFields(options)))),
    hold: (options) => __step(Object.assign({op:'hold',target,element:__wire(element),observe:false}, __holdFields(options))),
    fill: async (value, options) => { var ms = __stepTimeout(options); return __fillDone(target, element, index, options, await __viaState(target, element, (el) => __step({op:'fill',target,element:__wire(el),value:String(value),observe:false,...(options && options.human === true ? {human:true} : {}),...(options && options.pace === 'human' ? {humanPace:true} : {}),...(options && options.force === true ? {force:true} : {}),...(options && options.escapes === true ? {escapes:true} : {}),...(options && options.verify === false ? {verify:false} : {}),...(ms !== undefined ? {timeoutMs: ms} : {})}))); },
    press: (key, options) => __press(target, element, key, options, __pressKeys.includes(String(key)) && index === undefined && !(element.filters || element.regex) ? undefined : loc),
    getByRole: (role, options = {}) => {
      if (element.kind !== 'query' || element.by !== 'css') throw Error('Scope with page.locator(css).getByRole(...)');
      return __locator(target,__withOptions({kind:'locator',role,name:options.name === undefined ? '' : String(options.name),exact:options.name !== undefined,scope:element.value}, options));
    },
    locator: (selector) => {
      if (element.kind !== 'query' || element.by !== 'css') throw Error('Scope with a CSS locator');
      return __locator(target,{kind:'query',by:'css',value:selector,scope:element.value});
    },
  }, index)));
  return loc;
}
// Playwright's hasText / hasNotText / has / hasNot options become page-side filters on the locator.
function __withOptions(element, options = {}) {
  var encode = (value) => value instanceof RegExp ? [value.source, value.flags] : value;
  var filter = {};
  if (options.hasText !== undefined) filter.hasText = encode(options.hasText);
  if (options.hasNotText !== undefined) filter.hasNotText = encode(options.hasNotText);
  if (options.has && options.has.element) filter.has = __spec(options.has.element);
  if (options.hasNot && options.hasNot.element) filter.hasNot = __spec(options.hasNot.element);
  if (options.exact !== undefined && element.kind === 'query') element = {...element, exact: !!options.exact};
  return Object.keys(filter).length ? {...element, filters: [...(element.filters || []), filter]} : element;
}
function __withFilter(element, filter) { return {...element, filters: [...(element.filters || []), filter]}; }
// Waits in 8 s steps (the engine's cap per wait) until the download leaves in_progress.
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
}
var browser = Object.freeze({
  waitFor: (event, options = {}) => __event(options.target || __lastTarget,event,options),
  // Listed tabs work as pages too (agents call tab.locator(...) or use tab.id); attach a tab
  // before acting on it, whoever opened it.
  tabs: Object.assign(async (query) => {
      var options = query && typeof query === 'object' ? query : (query ? {query: query} : {});
      var result = await __step({op:'listTabs',
        ...(options.query ? {query: options.query} : {}),
        ...(options.mine === true ? {mine:true} : {}),
        ...(options.all === true ? {all:true} : {})});
      __focusedWindowId = result.focusedWindowId;
      var listed = result.tabs.map(tab => __listedTab(__compactTab(tab)));
      if (listed.length > 64) console.log('[warn] ' + listed.length + ' tabs are open; pass a query or {mine:true} to narrow the list. Every tool still works on one tab.');
      // mine: only the tabs this chat or session opened (informational; every tab is available).
      return options.mine === true ? listed.filter(tab => tab.mine) : listed;
    },
    {list: async (query) => browser.tabs(query)}),
  // The tabs this chat or session opened; browser.tabs({mine:true}) answers the same list.
  myTabs: () => browser.tabs({mine:true}),
  // This session's space: its tabs, their stable labels, finishing or handing it over, and the
  // tidy-up that closes everything this chat or session opened.
  session: Object.freeze({
    spaces: async () => (await __step({op:'session', target: await __hostTarget(), action:'list'})).data.spaces,
    finish: async (options = {}) => (await __step({op:'session', target: await __hostTarget(), action:'finish', keep: (options.keep || []).map(String)})).data,
    claim: async () => (await __step({op:'session', target: await __hostTarget(), action:'claim'})).data,
    close: () => __call({session:'close'}),
    reap: () => __call({session:'reap'}), // everything it opened, closed: a failed run leaves no stray tabs
  }),
  // Close any tab: this session's, the user's or another session's. A tab in Split View is
  // unsplit first.
  closeTab: async (tab) => {
    var id = __tabId(tab); if (id === undefined) throw Error('INVALID_TARGET: browser.closeTab needs a tab id or a tab from browser.tabs()');
    var known = [...__tabs.values()].find((item) => item.target?.tabId === id);
    var result = await __call({tabs:'close', tabId:id});
    __closedTabs.set(id, { url: known?.url || '', at: Date.now() });
    __forgetTab(id);
    return result;
  },
  // The tab the user is looking at: the active tab of the window they last focused, as a page.
  activeTab: async () => {
    // A web page: Graft's own pages and about:blank are listed and drivable, but they are not what the user is looking at.
    var tabs = (await browser.tabs()).filter(tab => !tab.heldByOther && !tab.graftUi && !/^about:/.test(String(tab.url || '')));
    var tab = tabs.find(listed => listed.active && (__focusedWindowId === undefined || listed.windowId === __focusedWindowId))
      || tabs.find(listed => listed.active);
    if (!tab) throw Error('TARGET_LOST: the active tab is not one this chat can use (it is a new tab, a browser page, or a tab another chat is driving). browser.openTab(url) opens in the background: keep the page it returns (const p = await browser.openTab(url)) instead of calling browser.activeTab()');
    await browser.attachTab(tab.target);
    return tab;
  },
  getActiveTab: async () => browser.activeTab(),
  // Reorder tabs (the user's too): browser.moveTab(tabIdOrPage | [..], {index, windowId}); index -1 = end.
  moveTab: (tabs, options = {}) => {
    var ids = (Array.isArray(tabs) ? tabs : [tabs]).map(tab => __tabId(tab)); if (ids.some(id => id === undefined)) throw Error('INVALID_TARGET: browser.moveTab needs tab ids or tabs from browser.tabs()');
    if (typeof options === 'number') options = {index: options};
    return __call({tabs:'move', tabIds: ids, index: options.index ?? -1, ...(options.windowId !== undefined ? {windowId: options.windowId} : {})});
  },
  openTab: async (url, options = {}) => {
    url = String(url);
    __refuseFileUrl(url);
    const origin = __originOf(url);
    const originKey = origin || url;
    __openingOrigin.set(originKey, (__openingOrigin.get(originKey) || 0) + 1);
    try {
      // {browser: 'viewer'} names a profile (browser.profiles()); several and none named: the focused one.
      const clientInstanceId = await __pickClient(options, __lastTarget);
      // Parallel opens on one site (Promise.all) each get their own tab so they never stomp on one
      // another. An open tab on this exact page is reused; a different page on the site opens its
      // own tab, and {reuse: true} asks to navigate the working tab instead.
      const concurrent = (__openingOrigin.get(originKey) || 0) > 1;
      const freshTab = concurrent || options.newTab === true || options.new === true || options.window || options.readOnly === true || options.allowedOrigins || options.windowOf !== undefined;
      var known = freshTab ? undefined : (__openedFor(url) || (options.reuse === true ? __opened.get(originKey) : undefined));
      if (known && __busy.has(__key(known))) known = undefined;
      if (known) {
        var busyKey = __key(known);
        __busy.add(busyKey);
        try {
          const live = (await browser.tabs()).find(tab => __key(tab.target) === __key(known));
          if (live) {
            const same = __sameOpenUrl(live.url, url);
            await bu.use(known);
            if (options.quiet === true) await __call({quiet:{target:known, enabled:true, ...(options.ads === true ? {ads:true} : {})}});
            if (!same) await browser.page(known).navigate(url);
            console.log('[ok] openTab reused tab ' + known.tabId + ' for ' + url + (same ? '' : ' (navigated)') + '; pass {newTab: true} for a separate tab');
            return __openResult(live, true);
          }
          // A working tab the user closed is not a failure: open a fresh one and say so. One this
          // session closed itself needs no word.
          if (!__closedTabs.has(known.tabId)) console.log('[warn] the working tab ' + known.tabId + ' for ' + originKey + ' was closed; opened a fresh tab');
        } finally { __busy.delete(busyKey); }
      }
      const result = await __step({op:'openTab', clientInstanceId, url,
        foreground: options.foreground === true, ...__placementStep(options),
        ...(options.referer ? {referer: String(options.referer)} : {}),
        ...(options.quiet === true ? {quiet:true} : {}),
        ...(options.ads === true ? {ads:true} : {}),
        ...(options.space === 'window' || options.space === 'tabs' ? {space: options.space} : {}),
        ...(options.present === false ? {present:false} : {}),
        ...(options.readOnly === true ? {readOnly:true} : {}),
        ...(options.allowedOrigins ? {allowedOrigins: [].concat(options.allowedOrigins).map(String)} : {}),
        ...(options.windowOf !== undefined && __tabId(options.windowOf) !== undefined ? {windowOf: __tabId(options.windowOf)} : {}),
        ...(options.timeoutMs ? {timeoutMs: Math.max(500, Math.min(Number(options.timeoutMs) || 0, 120000))} : {}),
        ...(options.window ? {window: {width: Math.round(options.window.width ?? 1920), height: Math.round(options.window.height ?? 1080)}} : {})});
      if (!options.window && options.readOnly !== true && !options.allowedOrigins) { __opened.set(originKey, result.tab.target); __opened.set(url, result.tab.target); }
      // What an earlier session learned about this host (a gate, a required referer, a play click)
      // arrives as one line, so a new run starts where the last one ended.
      __call({learned:{url}}).then((note) => {
        if (note && note.hint) console.log('[learned] ' + note.hint);
      }).catch(() => {});
      await bu.use(result.tab.target);
      if (result.navigation === 'failed') {
        __noteNavError(result.tab.target, url, 'openTab', result.reason || 'navigation failed');
        console.log('[warn] tab ' + result.tab.target.tabId + ' opened, but ' + url + ' did not load: ' + (result.reason || 'navigation failed') + '; the tab is still yours (page.navigation is "failed", page.lastError says why)');
      }
      // The challenge check and the paywall check read the page independently: run them together.
      await Promise.all([
        result.navigation === 'failed' ? null : __noteChallenge(result.tab.target, url),
        __pnWallNote(result.tab.target),
      ]);
      return __openResult(result.tab, false, result.navigation === 'failed' ? result.reason : undefined);
    } finally {
      var left = (__openingOrigin.get(originKey) || 1) - 1;
      if (left > 0) __openingOrigin.set(originKey, left); else __openingOrigin.delete(originKey);
    }
  },
  // A tab kept for later: an open tab on the URL is reused (and attached to this session) unless
  // another active session holds it, else a new one opens and is kept. Kept tabs survive tidy-up.
  keepPage: async (url, options = {}) => {
    var wanted = String(url);
    var tabs = (await browser.tabs()).filter(tab => !tab.heldByOther);
    var match = tabs.find(tab => tab.url === wanted) || tabs.find(tab => tab.url.split('#')[0] === wanted.split('#')[0]);
    if (match) {
      var kept = await browser.attachTab(match.target);
      await kept.keep();
      console.log('[ok] keepPage reused tab ' + match.id + ' for ' + wanted);
      return kept;
    }
    var page = await browser.openTab(wanted, {...options, ...(options.newTab === undefined ? {newTab:true} : {})});
    await page.keep();
    return page;
  },
  // Fetch without a tab: from the extension, with the user's cookies (credentials: 'omit' to skip).
  // A failed fetch carries why it failed: kind (dns, tls, refused, reset, timeout, cors,
  // blocked-page), host, and networkBlock for a name that resolves to a block or sinkhole page.
  fetch: async (url, init = {}) => {
    // asOrigin: the request carries the URL's own origin as Referer and Origin, the shorthand for
    // an API that refuses a bare call. An explicit referer/origin header wins.
    var request = {...init};
    if (request.asOrigin) {
      var origin = new URL(String(url)).origin;
      request.headers = {referer: origin + '/', origin, ...(request.headers || {})};
      delete request.asOrigin;
    }
    try { return await __call({fetch: {...request, url: String(url)}}); }
    catch (error) { throw __fetchFailure(error); }
  },
  // Recordings the recordAgentTabs setting made of chats' tabs; a screen recorder saves each one
  // with saveTake and edits them with the chat's trace.
  takes: async (chatId) => __call({takes: 'list', ...(chatId ? {chatId: String(chatId)} : {})}),
  saveTake: async (tabId, name) => {
    tabId = __tabId(tabId); var take = await __call({takes: 'stop', tabId});
    var done = take && take.stopped;
    if (!done) throw Error('RECORDING_FAILED: ' + ((take && take.error) || 'no video'));
    var base = String(name || 'take-' + tabId).replace(/[^A-Za-z0-9._-]+/g, '-');
    var file = /[.](mp4|webm)$/.test(base) ? base : base + (String(done.mimeType).includes('mp4') ? '.mp4' : '.webm');
    try {
      for (var offset = 0; offset < done.bytes; offset += 750000) {
        var part = await __call({takes: 'read', tabId, offset});
        await __call({workspace: offset ? 'append' : 'artifact', name: file, value: part.base64, base64: true});
      }
    } finally { await __call({takes: 'drop', tabId}).catch(() => {}); }
    return {saved: file, chatId: take.chatId, url: take.url, ...(take.chat ? {chat: true} : {}), ...(take.title ? {title: take.title} : {}), ...(take.favicon ? {favicon: take.favicon} : {}), mode: done.mode, bytes: done.bytes, ms: done.ms, firstFrameAt: done.firstFrameAt, steadyAt: done.steadyAt ?? done.firstFrameAt, width: done.width, height: done.height, ...(done.frames ? {frames: done.frames} : {})};
  },
  dropTake: async (tabId) => __call({takes: 'drop', tabId: __tabId(tabId)}),
  // The chat's workspace, read as well as written: a path is relative to the session's folder and
  // can never leave it. write is artifact().
  workspace: Object.freeze({
    // A host answers the request itself, or wraps it in {data}; both shapes read the same.
    read: async (name) => {
      var reply = await __call({workspace:'read', name:String(name)});
      var data = reply && reply.data !== undefined ? reply.data : reply;
      return data ? data.text : undefined;
    },
    list: async (folder = '') => {
      var reply = await __call({workspace:'list', name:String(folder)});
      var data = reply && reply.data !== undefined ? reply.data : reply;
      return (data && data.entries) || [];
    },
    write: (name, data) => artifact(name, data),
  }),
  // Cookies for the whole browser: filtered by url or domain. Values stay hidden unless asked,
  // so listing never carries a token into a trace.
  cookies: Object.freeze({
    list: async (filter = {}) => (await __step({op:'cookies', target: await __hostTarget(), action:'list', ...filter})).data,
    get: async (name, filter = {}) => (await __step({op:'cookies', target: await __hostTarget(), action:'get', name:String(name), ...filter})).data,
    set: async (cookie) => (await __step({op:'cookies', target: await __hostTarget(), action:'set', ...cookie})).data,
    remove: async (name, filter = {}) => (await __step({op:'cookies', target: await __hostTarget(), action:'remove', name:String(name), ...filter})).data,
    clear: async (filter = {}) => (await __step({op:'cookies', target: await __hostTarget(), action:'clear', ...filter})).data,
  }),
  // Every tab the session worked in, after the fact: a bounded store that survives a tab closing.
  network: Object.freeze({
    list: async (filter = {}) => (await __step({op:'networkStore', target: await __hostTarget(), action:'list', ...__netFilter(filter)})).data,
    get: async (id) => (await __step({op:'networkStore', target: await __hostTarget(), action:'get', id:String(id)})).data,
    body: async (id) => (await __step({op:'networkStore', target: await __hostTarget(), action:'body', id:String(id)})).data,
    curl: async (id, options = {}) => (await __step({op:'networkStore', target: await __hostTarget(), action:'curl', id:String(id), ...(options.secrets ? {secrets:true} : {})})).data,
    origins: async () => (await __step({op:'networkStore', target: await __hostTarget(), action:'origins'})).data,
    stats: async () => (await __step({op:'networkStore', target: await __hostTarget(), action:'stats'})).data,
    har: async (filter = {}) => (await __step({op:'networkStore', target: await __hostTarget(), action:'har', ...__netFilter(filter)})).data,
    save: async (name = 'network.har', filter = {}) => { var har = await browser.network.har({...filter, raw:false}); await artifact(name, JSON.stringify(har)); return {saved: name}; },
    clear: async () => (await __step({op:'networkStore', target: await __hostTarget(), action:'clear'})).data,
  }),
  // What is queued or running: per-tab queues and the lock for what a step shares.
  scheduler: async () => (await __step({op:'scheduler', target: await __hostTarget()})).data,
  // Windows and zoom: the browser's own window list, resizing, and per-tab zoom.
  windows: __windows, workspaces: __visualMediaWorkspaces, suspension: __visualMediaSuspension,
  setZoom: (factor, tabId) => __zoom(factor, tabId === undefined ? undefined : __tabId(tabId) ?? tabId),
  // How agents look and run here, for when the user asks: browser.settings() lists each setting
  // with its value and choices; browser.settings({name: value}) changes them and returns all.
  // Reloads this extension (after an update); the cell's answer may not arrive.
  reloadExtension: () => __call({extension: 'reload'}),
  settings: (changes) => __call(changes ? {settings: 'set', values: changes} : {settings: 'get'}),
  // The compact index by default; help(topic) (or browser.help(topic)) loads the full text.
  help: (topic) => help(topic),
  // Whether tabs an agent opens are grouped. browser.tabGrouping(false) turns grouping off and
  // takes back every tab an agent had grouped; browser.tabGrouping() reads the setting.
  tabGrouping: async (enabled) => {
    var result = await __call(typeof enabled === 'boolean'
      ? {tabGroups:'set', enabled}
      : {tabGroups:'get'});
    return result.enabled === true;
  },
  pool: Object.assign((items, worker, options = {}) => __pool(items, worker, options), {map: (items, worker, options) => options && options.across ? __poolAcross(items, worker, options) : __poolMap(items, worker, options)}),
  // browser.profiles(): the connected Chrome profiles; browser.diff(a, b): what differs between two values.
  profiles: () => __profiles(), diff: (a, b, options) => __diff(a, b, options),
  // Server clock and exact timing: browser.clock(url) -> {serverOffsetMs, rttMs}; browser.scheduleAt(ms, fn, {offsetMs, leadMs, signal}).
  clock: (url, options) => __clockSync(String(url), options),
  scheduleAt: (at, fn, options) => __timing.scheduleAt(typeof at === 'number' ? at : Date.parse(at), fn, options),
  // Named cookie jars per site: browser.accounts.save(site, name) / switch / list / current / remove. Metadata only.
  accounts: __accounts,
  // Generalized isolated account contexts: browser.isolatedContexts.create({name?, openUrl?,
  // site?, account?, jarText?|cookies?}) / load(name, {...}) / dispose(name) / list(). An
  // ephemeral browser context with its own cookies; the main profile is never touched.
  isolatedContexts: __isolatedContexts,
  // Close every tab this chat/session opened (page.keep tabs stay), returning {closed, remaining}.
  reset: () => __call({tabs:'reset'}),
  // Many pages past the cell deadline: start a job, then check it in a later cell.
  job: __job,
  // Act at an exact moment with a warmed tab, a prefilled form and retries: browser.snipe({at, url, prepare, fire, done}).
  snipe: (options) => __snipe(options),
  // What is new, changed or gone since the last call with that name: browser.changes(name, items, {key}).
  changes: (name, items, options) => __changes(name, items, options),
  // Bulk capture over many URLs (a job mode): browser.sweep(urls, {gate, capture, play, evidence}).
  sweep: __sweep,
  // Stop a running job: browser.jobCancel(jobId), then browser.job(id) reports cancelled.
  jobCancel: (id) => __call({job:{action:'cancel', id:String(id)}}),
  downloads: Object.freeze({
    list: (text = "", options = {}) => __call({downloads:"list", text, ...options}),
  }),
  // Messages to other installed extensions that accept them, by extension id.
  sendToExtension: (id, message) => __call({extension: String(id), message}),
  // Lasting changes to sites, applied on every visit: {name, sites, css, zaps, actions, network, js}.
  boosts: Object.freeze({
    list: (url) => __call({boosts:"list", ...(url ? {url: String(url)} : {})}),
    get: (id) => __call({boosts:"get", id}),
    save: async (boost) => { var saved = await __call({boosts:"save", boost}); if (saved && saved.warning) console.log(saved.warning); return saved; },
    remove: (id) => __call({boosts:"remove", id}),
    enable: (id, enabled = true) => __call({boosts:"enable", id, enabled}),
    undo: (id) => __call({boosts:"undo", id}),
  }),
  // The active tab, open tabs, recent and most used sites, and history/bookmark matches for a request.
  context: (request = "", options = {}) => __context(request, options),
  // Who the run is: the Google accounts signed in on the web (authuser order).
  identity: Object.freeze({ accounts: () => __call({identity:"accounts"}) }),
  ...__overlayApi,
  // {since, until} counts each page's visits; without them, visits stay all-time totals.
  history: Object.freeze({ search: (text = "", options = {}) => __call({history:"search", text, ...options}), top: (options = {}) => __call({history:"top", ...options}) }),
  // The sites on Chrome's new-tab page (most visited), no permission prompt beyond topSites.
  topSites: () => __call({topSites:"list"}),
  // A page's article, a link's oEmbed preview and a whole page read; no tab unless read renders.
  article: (url, options) => __article(url, options),
  oembed: (url, options) => __oembed(url, options),
  read: (url, options) => __readUrl(url, options),
  bookmarks: Object.freeze({
    search: (query, options = {}) => __call({bookmarks:"search", query, ...options}),
    tree: () => __call({bookmarks:"tree"}),
    children: (id) => __call({bookmarks:"children", id}),
    create: (bookmark) => __call({bookmarks:"create", ...bookmark}),
    update: (id, changes) => __call({bookmarks:"update", id, ...changes}),
    move: (id, destination) => __call({bookmarks:"move", id, ...destination}),
    remove: (id, options = {}) => __call({bookmarks:"remove", id, ...options}),
  }),
  // Agents sometimes ask for a tab object by id: browser.tab(tabId or a listed tab).
  tab: async (tab) => bu.use(typeof tab === 'object' && tab && !__isTargetKey(tab) ? (tab.target || tab) : tab),
  getTab: async (tab) => browser.tab(tab),
  // Attach any tab, whoever opened it or is driving it. Actions in one tab queue.
  attachTab: async (target) => {
    target = await __tabTarget(target);
    await __step({op:'attachTab', target});
    var attached = await bu.use(target);
    await attached.inspect(() => 1);
    return attached;
  },
  // A tab id, a session label, or a listed tab is that tab's target when the session already knows it.
  // The async bind in __step covers the first call, before any list has come back.
  page: (target) => (__lastTarget = (target = __targetNow(target)), Object.freeze(__extendPage(target, {
    target,
    // The same observation as bu.state, scoped to this tab.
    state: (options = {}) => bu.state(Object.assign({}, options && typeof options === 'object' ? options : {}, {target: target})),
    // Why the last navigation failed, if it did: { code, url, stage, message, at }. The page is
    // left as it is, so it can still be read or evaluated.
    get lastError() { return __lastErrors.get(__key(target)) || null; },
    // Both page.url / page.title (properties) and page.url() / await page.title() (Playwright) work.
    get url() { return __callableString(() => __tabs.get(__key(target))?.url || __states.get(__key(target))?.url); },
    get title() { return __callableString(() => __tabs.get(__key(target))?.title,
      () => __withTimeout(browser.page(target).inspect(() => document.title), 5000, 'PAGE_READ_TIMEOUT')); },
    [Symbol.for('nodejs.util.inspect.custom')]() { return {target,url:String(this.url),title:String(this.title)}; },
    waitForEvent: (event, options = {}) => __event(target,event,options),
    expect: async (event, action, options = {}) => {var wait=__event(target,event,options);await wait.ready;try {await action();return await wait;}catch(error){await wait.dispose().catch(()=>{});throw error;}},
    frames: () => __listPromise(__step({op:'frames',target,action:'list'}).then((r) => (Array.isArray(r.data) ? r.data : []).map(info=>__framePage(target,info))), 'page.frames'),
    // Files from the workspace, or image/file URLs (saved to the workspace first). The selector can be
    // the file input, or the upload button or drop zone it belongs to; leave it out for the page's only one.
    upload: async (selector, files) => {
      if (files === undefined) { files = selector; selector = 'input[type=file]'; }
      var local = [];
      for (var file of [].concat(files)) local.push(__isMediaUrl(file) ? (await __saveMedia(target, file, {folder:'uploads'}))[0].saved : file);
      return __step({op:'upload',target,selector,files:local});
    },
    // Saves images, videos or files into the workspace: a URL, or a selector (img, video, a, canvas,
    // or any element with a background image); {all:true} saves every match. Uses the user's cookies.
    saveMedia: (what, options = {}) => __saveMedia(target, what, options),
    setFileInputFiles: (backendNodeId, files) => __step({op:'upload',target,backendNodeId,files}),
    clickAt: (x,y,options) => __step(Object.assign({op:'pointer',target,action:'click',x,y}, __pointerFields(options))),
    hold: (element, options) => { var loc = __locatorFor(target, element); return loc ? loc.hold(options) : __step(Object.assign({op:'hold',target,element:__wire(__element(target, element)),observe:false}, __holdFields(options))); },
    holdAt: (x, y, options) => __step(Object.assign({op:'hold',target,x:Number(x),y:Number(y),observe:false}, __holdFields(options))),
    doubleClickAt: (x,y,options) => __step(Object.assign({op:'pointer',target,action:'doubleClick',x,y}, __pointerFields(options))),
    hover: (x,y) => __step({op:'pointer',target,action:'hover',x,y}),
    // drag(x1, y1, toX, toY), or drag({path: [{x, y}, …], steps}) for a curved slider or drawing.
    drag: (xOrOptions, y, toX, toY) => __drag(target, xOrOptions, y, toX, toY),
    keyboard: (keys, options) => __step({op:'keys',target,keys,...(options && options.human === true ? {human:true} : {})}),
    reconnect: () => __step({op:'reconnect',target}),
    // page.download(url, {wait: true}) returns once the file is saved: {path, state: 'complete'}.
    download: async (url, options) => {
      var opts = typeof options === 'string' ? {filename: options} : (options || {});
      var started = (await __step({op:'downloads',target,action:'start',url,...(opts.filename?{filename:opts.filename}:{})})).data;
      return opts.wait ? __downloadDone(target, started, Number(opts.timeoutMs) || 60000) : started;
    },
    resolveDownload: async (token) => (await __step({op:'downloads',target,action:'resolve',token})).data,
    waitForDownload: async (downloadId, options = {}) => {var deadline=Date.now()+(options.timeoutMs??20000);while(Date.now()<deadline){var result=(await __step({op:'downloads',target,action:'wait',downloadId,timeoutMs:Math.min(1000,deadline-Date.now())})).data;if(result.state==='complete')return result;if(result.state==='interrupted')throw Error('DOWNLOAD_INTERRUPTED: '+result.error);}throw Error('TIMEOUT: download still in progress; do not start it again');},
    cancelDownload: (downloadId) => __step({op:'downloads',target,action:'cancel',downloadId}),
    read: (selector, options = {}) => __step({op:"read", target, selector: String(selector),
      ...(options.limit !== undefined ? {limit: __clamp(options.limit, 1, 100)} : {}),
      ...(options.textLimit !== undefined ? {textLimit: __clamp(options.textLimit, 1, 4000)} : {}),
      ...(Array.isArray(options.attributes) ? {attributes: options.attributes.filter(a => /^[\\w-]{1,80}$/.test(a)).slice(0, 10)} : {})}),
    // What this page is: ready, empty, loading, login, challenge, not-found or error, with why.
    readiness: async () => (await __step({op:'readiness', target})).data,
    // Waits out loading, then returns the readiness it settled on (or the last one, timedOut).
    waitReady: async (options = {}) => {
      var deadline = Date.now() + (options.timeoutMs ?? 15000);
      while (true) {
        var state = (await __step({op:'readiness', target})).data;
        if (state.state !== 'loading') return state;
        if (Date.now() >= deadline) return {...state, timedOut: true};
        await __sleep(Math.min(500, Math.max(100, options.intervalMs ?? 250)));
      }
    },
    // A number waits that many milliseconds; a selector waits for it (timeouts above the engine cap keep polling).
    wait: (selector, options = {}) => typeof selector === 'number' ? __sleep(selector) : __waitSelector(target, selector, options),
    navigate: async (url, options = {}) => {
      var destination = __absoluteUrl(url, target);
      __refuseFileUrl(destination);
      try {
        var navTimeout = options.timeoutMs ?? options.timeout;
        var result = await __step({op:"navigate", target, url: destination,
          ...(options.referer ? {referer: String(options.referer)} : {}),
          ...(options.present === false ? {present:false} : {}),
          ...(navTimeout ? {timeoutMs: Math.max(500, Math.min(Number(navTimeout) || 0, 120000))} : {})});
        __lastErrors.delete(__key(target));
        if (result && result.data && result.data.note) console.log(result.data.note);
        __throwIfStuck(result, destination);
        if (!(result && result.data && result.data.timedOut)) await __noteChallenge(target, destination);
        return result;
      } catch (error) {
        __noteNavError(target, destination, 'navigate', error);
        throw error;
      }
    },
    diagnostics: (clear = false) => __step({op:"diagnostics", target, clear}),
    // The address the browser connected to for this page, i.e. what its resolver returned.
    dns: async () => {
      var entries = await browser.page(target).network.list().catch(() => []);
      var hit = entries.find((entry) => entry.remoteIPAddress);
      if (!hit) return null;
      var host = '';
      try { host = new URL(hit.url).hostname; } catch (error) {}
      return {host, address: hit.remoteIPAddress, url: hit.url};
    },
    // A rolling 1,000-entry console ring for this tab (code-api-console.ts).
    console: __pageConsole(target),
    fileChooser: __pageFileChooser(target),
    // Reports what this page can tell about being driven. Diagnostic only: nothing is hidden.
    stealthCheck: async () => {
      var probe = (await __step({op:"evaluate", target, expression:__anonymous('(' + __stealthProbe.toString() + ')()')})).data.value;
      return (await __step({op:"stealth", target, probe: probe || {}})).data;
    },
    dialog: Object.freeze({
      expect: async (answer) => {
        var wanted = String(answer ?? '');
        if (!wanted) throw Error('INVALID_INPUT: page.dialog.expect needs "dismiss", "accept", or the prompt text');
        return (await __step({op:'dialog', target, expect: wanted})).data;
      },
    }),
    dialogs: async (mode = 'accept', promptText = '') => {
      var shim = '(' + __dialogShim.toString() + ')(' + JSON.stringify({mode, promptText}) + ')';
      await __step({op:'cdp', target, method:'Page.addScriptToEvaluateOnNewDocument', params:{source: shim}});
      await __step({op:'evaluate', target, expression: shim});
      return {mode};
    },
    pdf: async (name = 'page.pdf', options = {}) => {
      var result = await __step({op:'cdp', target, method:'Page.printToPDF', params:{printBackground:true, ...options}});
      await __call({workspace:'artifact', name, value: result.data.value.data, base64: true});
      return {saved: name};
    },
    emulate: async (options = {}) => {
      var page = browser.page(target), device = __devices[String(options.device || '').toLowerCase()];
      var apply = async () => {
        if (device) {
          await page.cdp('Emulation.setDeviceMetricsOverride', {width: device.width, height: device.height, deviceScaleFactor: device.scale, mobile: true});
          await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: true});
          await page.cdp('Emulation.setUserAgentOverride', {userAgent: device.userAgent});
        }
        if (options.colorScheme) await page.cdp('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: options.colorScheme}]});
        if (options.timezone) await page.cdp('Emulation.setTimezoneOverride', {timezoneId: options.timezone});
        if (options.locale) await page.cdp('Emulation.setLocaleOverride', {locale: options.locale});
      };
      if (options.reset) {
        await page.cdp('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
        await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: false}).catch(() => {});
        await page.cdp('Emulation.setUserAgentOverride', {userAgent: ''}).catch(() => {});
        await page.cdp('Emulation.setEmulatedMedia', {features: []}).catch(() => {});
        await page.cdp('Emulation.setTimezoneOverride', {timezoneId: ''}).catch(() => {});
        await page.cdp('Emulation.setLocaleOverride', {}).catch(() => {});
        return {reset: true};
      }
      if (options.device && !device) throw Error('Unknown device; use one of ' + Object.keys(__devices).join(', '));
      // Emulate, reload so sites that pick a layout from the user agent serve the mobile one, then
      // emulate again: a reload can reconnect the debugger, and a new session starts without them.
      await apply();
      if (device && options.reload !== false) {
        await page.cdp('Page.reload', {});
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        await apply();
      }
      return {device: options.device, colorScheme: options.colorScheme, timezone: options.timezone, locale: options.locale};
    },
    popups: () => __step({op:"popups", target}),
    removePreview: (scriptId) => __step({op:"siteScript", target, action:"remove", scriptId}),
    snapshot: (options = {}) => { const {max,target:ignored,...filters}=options; return __step({op:'observe',target,kind:'semantic',...filters}); },
    // A ref is an element, never CSS: page.locator("f3:e2").fill() acts on that node.
    locator: (selector, options = {}) => { if (__TARGET_REF.test(String(selector).trim())) return __locator(target, __element(target, String(selector).trim())); var parsed = __parseSelector(String(selector)); return __locator(target,__withOptions(parsed.spec, options), parsed.index); },
    getByRole: (role, options = {}) => __locator(target,__withOptions({kind:'locator',role,name:options.name === undefined ? '' : String(options.name),exact:options.name !== undefined && options.exact !== false}, options)),
    getByText: (value, options = {}) => __locator(target,__withOptions({kind:'query',by:'text',value:String(value)}, options)),
    getByLabel: (value, options = {}) => __locator(target,__withOptions({kind:'query',by:'label',value:String(value)}, options)),
    getByPlaceholder: (value, options = {}) => __locator(target,__withOptions({kind:'query',by:'placeholder',value:String(value)}, options)),
    press: (element, key, options = {}) => key === undefined ? __pressAlone(target, element) : __retryStale(target, () => __press(target, __element(target, element), key, options, __locatorFor(target, element) || undefined)),
    screenshot: (options = {}) => options.labels ? __labeledScreenshot(target, options) : __step({op:'observe', target, kind:'screenshot', ...(options.format === 'png' || options.format === 'jpeg' ? {format: options.format} : {}), ...(options.fullSize === true ? {fullSize: true} : {})}),
    diffScreenshot: (baseline, options = {}) => __diffScreenshot(target, baseline, options),
    recordDemonstration: (options = {}) => __recordDemonstration(target, options),
    actionReceipt: (action, options = {}) => __actionReceipt(target, action, options),
    // One resolver for ids, frame and tab refs, exact visible names and CSS (code-api-target.ts).
    click: async (element, options) => __clickResolved(target, await __resolveTarget(target, element), options),
    fill: async (element, value, options) => __fillResolved(target, await __resolveTarget(target, element), value, options),
    paste: (element, html, text = '') => __step({op:'paste',target,element:__wire(__element(target,element)),html:String(html),text:String(text || html.replace(/<[^>]+>/g, ' ')),observe:false}),
    // Runs in the page's own world, as written. {isolated: true} runs it against the same DOM in a
    // separate world the page's scripts cannot see (no page globals there).
    evaluate: async (fn, arg, options) => (__readNudge(fn), (await __step({op:'evaluate',target,expression:__expression(fn,arg),...(options && options.isolated ? {world:'isolated'} : {})})).data.value),
    control: async () => (await __step({op:'control', target, action:'status'})).data,
    waitForControl: async (options = {}) =>
      (await __step({op:'control', target, action:'wait', timeoutMs: Math.min(Number(options.timeoutMs ?? options.timeout ?? 30000) || 0, 120000)})).data,
    giveBack: async () => (await __step({op:'control', target, action:'giveback'})).data,
    inspect: async (fn, arg) => (await __step({op:'evaluate',target,expression:__anonymous(__expression(fn,arg))},true)).data.value,
    // Graft's own DOM reads: same as inspect, in an isolated world, so a page that wraps DOM
    // methods to catch automation never sees them.
    peek: async (fn, arg) => (await __step({op:'evaluate',target,expression:__expression(fn,arg),world:'isolated'},true)).data.value,
    // Functions the page exposes on window, with their arity: what a page script can be built on.
    functions: async () => browser.page(target).inspect(__pageFunctions),
    // Extra request headers for this tab (delegates to page.rules.headers).
    setExtraHTTPHeaders: (headers) => __call({rules:'headers', target, headers}),
    pdfText: (options = {}) => browser.page(target).inspect(__readPdfText,options),
    cdp: async (method, params = {}) => (await __step({op:'cdp',target,method,params})).data.value,
    permissions: Object.freeze({
      allow: (type) => __call({permission:'set', target, type, setting:'allow'}),
      block: (type) => __call({permission:'set', target, type, setting:'block'}),
      reset: (type) => __call({permission:'set', target, type, setting:'ask'}),
    }),
    setLocation: async (latitude, longitude, accuracy = 50) => {
      // The grant needs optional contentSettings; without it the override and shim below still answer.
      await __call({permission:'set', target, type:'location', setting:'allow'}).catch((e) => { if (!/PERMISSION_NEEDED/.test(String(e && e.message))) throw e; });
      await __step({op:'cdp', target, method:'Emulation.setGeolocationOverride', params:{latitude, longitude, accuracy}});
      // When the OS has location turned off, Chrome still denies the request; answer it with the
      // chosen coordinates instead, on this page and on pages this tab loads later.
      const shim = '(' + __geolocationShim.toString() + ')(' + JSON.stringify({latitude, longitude, accuracy}) + ')';
      await __step({op:'cdp', target, method:'Page.addScriptToEvaluateOnNewDocument', params:{source: shim}});
      await __step({op:'evaluate', target, expression: shim});
      return {latitude, longitude};
    },
    rules: Object.freeze({
      block: (options) => __call({rules:"block", target, ...options}),
      headers: (headers) => __call({rules:"headers", target, headers}),
      mock: (url, body, contentType) => __call({rules:"mock", target, url, body, contentType}),
      list: () => __call({rules:"list", target}),
      clear: () => __call({rules:"clear", target}),
    }),
    network: Object.freeze({
      start: (options = {}) => __call({network:'start', target, ...options}),
      // The tab is recorded from its first request on, so this works without start(). An empty
      // list says why it is empty (it never is a bare []).
      list: async (options = {}) => {
        var filter = typeof options === 'string' ? {match: options} : {...options};
        // {quiet: true}: an internal probe, so an empty answer logs nothing.
        var quiet = filter.quiet === true; delete filter.quiet;
        var incremental = filter.cursor === true || filter.since !== undefined;
        var reply;
        try { reply = await __call({network:'list', target, ...filter}); }
        catch (error) {
          if (!/Not recording/.test(String(error && error.message))) throw error;
          await __call({network:'start', target});
          console.log('[ok] network capture started now (it was off, so nothing earlier was recorded); repeat the action or reload, then list again');
          reply = incremental ? {entries: [], cursor: 0} : [];
        }
        // Always a list, so net.slice / net.filter work even when the host answered with {entries}.
        var entries = incremental || !Array.isArray(reply) ? (reply && Array.isArray(reply.entries) ? reply.entries : []) : reply;
        if (!entries.length && !quiet) {
          var state = await __call({network:'state', target}).catch(() => ({}));
          var note = state.note;
          if (!note && state.recent && state.recent.length)
            note = 'no request matches ' + (filter.match ? '"' + filter.match + '"' : JSON.stringify(filter)) + ' here; captured: ' + state.recent.join(', ');
          if (note) {
            console.log('[ok] ' + note);
            Object.defineProperty(entries, 'note', {value: note, enumerable: false});
          }
        }
        // {since: lastCursor} reads only what arrived: {entries, cursor} for the next poll.
        return incremental ? {entries, cursor: (reply && reply.cursor) || 0} : entries;
      },
      // Resolves with the first request finishing after this call whose URL matches (substring or
      // /regex/), optionally a method and statuses: {url, status, headers, body}. Use it instead of
      // a sleep after a click, or start it first and await it after the click.
      waitFor: async (options = {}, extra = {}) => {
        var filter = typeof options === 'string' || options instanceof RegExp ? {match: options} : {...options, ...extra};
        if (filter.match instanceof RegExp) { filter.regex = true; filter.match = filter.match.source; }
        if (!filter.match && !filter.method && !filter.status && !filter.type) throw Error('page.network.waitFor needs a match (a URL part or /regex/), a method, a status or a type');
        return __call({network:'waitFor', target, ...filter});
      },
      get: (id) => __call({network:'get', target, id}),
      // Every captured request as a Node fetch script would need it: method, url, headers,
      // cookies and postData. {requests, script} — script is runnable Node (fetch + a body loop).
      export: async (filter = {}) => {
        var entries;
        try { entries = await __call({network:'list', target, ...filter}); }
        catch (error) {
          if (!/Not recording/.test(String(error && error.message))) throw error;
          await __call({network:'start', target});
          entries = [];
        }
        var requests = [];
        for (var entry of entries.slice(0, 200)) {
          var full = await __call({network:'get', target, id:entry.id});
          var headers = full.requestHeaders || {};
          var cookieName = Object.keys(headers).find((name) => name.toLowerCase() === 'cookie');
          requests.push({
            method: full.method,
            url: full.url,
            headers,
            cookies: cookieName ? headers[cookieName] : '',
            postData: full.requestBody === undefined ? null : full.requestBody,
            status: full.status,
            responseHeaders: full.responseHeaders || {},
          });
        }
        var script = '// Captured requests; fetch with the same method, headers and body.\\n' +
          'globalThis.requests = ' + JSON.stringify(requests, null, 2) + ';\\n';
        return {requests, script};
      },
      // Failed requests grouped by endpoint: statuses, sizes, timing, block headers and the last
      // success. Repeated probes of the same limit collapse into one entry.
      failures: async (options = {}) => {
        try { return await __call({network:'failures', target, ...(typeof options === 'string' ? {match: options} : options)}); }
        catch (error) {
          if (!/Not recording/.test(String(error && error.message))) throw error;
          await __call({network:'start', target});
          console.log('[ok] network capture started now; repeat the action, then failures() again');
          return [];
        }
      },
      body: (id, options = {}) => __call({network:'body', target, ...options, id}),
      har: (filter = {}) => __call({network:'har', target, ...filter}),
      save: async (name = 'network.har', filter = {}) => (await artifact(name, JSON.stringify(await __call({network:'har', target, ...filter, raw:false}))), {saved: name}),
      clear: () => __call({network:'clear', target}),
      // The requests it recorded come back as an array (stop's own fields kept on it).
      stop: () => __listPromise(__networkStop(target), 'page.network.stop'),
    }),
    fetchJson: async (url, init = {}) => {
      var result = await browser.page(target).evaluate(async ({url, init}) => {
        var response = await fetch(url, {credentials: 'include', ...init});
        var text = await response.text();
        var contentType = response.headers.get('content-type') || '';
        try { return {status: response.status, contentType, data: JSON.parse(text)}; } catch { return text.length > 200000 ? {status: response.status, contentType, tooLarge: text.length} : {status: response.status, contentType, text}; }
      }, {url, init});
      // A 200 text/html bot wall where JSON was expected is named, not parsed as data.
      var block = __detectSoftBlock({status: result.status, contentType: result.contentType, body: String(result.text !== undefined ? result.text : result.data || '').slice(0, 20000), expected: 'json'});
      if (block) throw Error(block.code + ': ' + block.reason + (block.vendor ? ' (' + block.vendor + ')' : '') + '; Next: open the site in its tab and let the check clear, or bu.handoff');
      // Never hand back cut text: a script saving it would write a corrupt file without knowing.
      if (result.tooLarge) throw Error('TOO_LARGE: ' + url + ' returned ' + result.tooLarge + ' characters of non-JSON text, over the 200000 limit. Read it in slices in the page: page.evaluate(async () => (await (await fetch(url)).text()).slice(0, 200000)), then .slice(200000, 400000), and so on.');
      if (result.status >= 400) throw Error('HTTP ' + result.status + ' from ' + url + ': ' + JSON.stringify(result.data ?? result.text).slice(0, 300));
      return result.data ?? result.text;
    },
    // Fetches a file with the page's own fetch inside this live tab (Chrome's TLS fingerprint,
    // cookies and WAF tokens stay the warm session's), checks its type and magic bytes, then
    // saves it to the workspace. {expect: 'pdf'|'json'|'zip'|'png'|'jpeg'|'binary'|'text'} rejects
    // an HTML bot wall instead of writing a broken file; {minIntervalMs} paces this host across
    // calls in the same session. Returns {path, bytes, status, url, contentType}.
    fetchToFile: (url, name, options = {}) => __fetchToFile(target, url, name, options),
    // Hands this tab to the user: it stays open after the run instead of being tidied away.
    keep: () => { __keptTabs.add(target.tabId); return __call({tabs:'keep', tabIds:[target.tabId]}); },
    close: () => browser.closeTab(target),
    waitFor: (fn, options = {}) => { var w = __waitInput(fn, options); return w.sleep != null ? sleep(w.sleep) : __waitCondition(target, w.expression, w.timeoutMs); },
    // Also takes {direction, amount} or a wheel-style {deltaY}.
    scroll: async (direction = 'down', amount = 1200, element) => {
      if (direction && typeof direction === 'object') {
        var o = direction;
        direction = o.direction || ((o.deltaY ?? o.y ?? 1) < 0 ? 'up' : 'down');
        amount = o.amount ?? Math.abs(o.deltaY ?? o.y ?? 1200);
      }
      var remaining = Math.max(40, Math.round(Number(amount) || 1200)), result;
      do {
        var chunk = Math.min(1200, Math.max(40, remaining));
        result = await __step({op:'scroll', target, direction, amount: chunk, ...(element ? {element} : {})});
        remaining -= chunk;
      } while (remaining >= 40);
      return result;
    },
    scrollToEnd: async (options = {}) => {
      const page = browser.page(target);
      const maxSteps = Math.min(40, Math.max(1, options.maxSteps || 30));
      let boundaryCount = 0, stalled = 0, last;
      for (let i = 0; i < maxSteps; i++) {
        last = await page.scroll(options.direction || 'down', options.amount || 1200, options.element);
        boundaryCount = last.scroll.atBoundary ? boundaryCount + 1 : 0;
        stalled = last.scroll.moved ? 0 : stalled + 1;
        if (boundaryCount >= 2) return {reachedEnd:true, reason:'boundary', steps:i+1, scroll:last.scroll};
        if (stalled >= 3) return {reachedEnd:false, reason:'no_progress', steps:i+1, scroll:last.scroll};
      }
      return {reachedEnd:false, reason:'step_limit', steps:maxSteps, scroll:last.scroll};
    },
  }))),
});
${browserFetchCompat}
`;
