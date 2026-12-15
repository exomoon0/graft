// page.atlas(), page.diff(), site.diff() and page.code.graphql() in the sandbox. The atlas is
// assembled from reads the page already has (glance controls, the network recording, store
// summaries, token NAMES) through the pure builder in native-browser-atlas.ts; no new page
// walk and no secret values: header values and store data never enter it. page.diff() also
// snapshots visible viewport main content (headings/articles/feed rows) beside the atlas
// baseline — never inside atlas() itself, whose byte budget is unchanged. The bundle harvester
// reads only JS the page already loaded (CDP Page.getResourceTree/Content for cross-origin
// chunks, Debugger scriptParsed sources, HTTP-cache/network chunk bodies) and returns
// operationName -> queryId/hash pairs. Mapped
// siteMapper.call healing (bundle heal, host-side) is unchanged; page.graphql.call gains the
// same one-shot refresh from this harvest (see code-api-posthoc-net.ts).
import {
  ATLAS_CAPS_LADDER,
  ATLAS_GRAPHQL_WORD,
  ATLAS_HASH_FIRST,
  ATLAS_HASH_SECOND,
  ATLAS_MAX_BYTES,
  ATLAS_MAX_DIFF,
  ATLAS_MAX_HARVEST,
  ATLAS_MAX_TEXT_CHARS,
  ATLAS_MAX_TEXTS,
  ATLAS_MAX_VIEWPORT,
  ATLAS_OP_NAME,
  ATLAS_PAIR_FIRST,
  ATLAS_PAIR_FIRST_MIN,
  ATLAS_PAIR_SECOND,
  ATLAS_PAIR_SECOND_MIN,
  ATLAS_PATH_PAIR,
  ATLAS_QUERY_ID,
  ATLAS_ROTATED_TEXT,
  ATLAS_SHA256,
  OBJECT_KEYS,
  atlasBoundValue,
  atlasBuild,
  atlasBytes,
  atlasCleanList,
  atlasControlsOf,
  atlasDiffOf,
  atlasEndpointsOf,
  atlasJoin,
  atlasKeyOf,
  atlasKeyed,
  atlasOf,
  atlasRefreshJson,
  atlasRefreshUrl,
  atlasScriptResourcesOf,
  atlasSlice,
  atlasStoresOf,
  atlasUrl,
  atlasViewportOf,
  atlasValidId,
  atlasValidOp,
  gqlRefreshCall,
  harvestGraphqlOf,
  harvestOneOf,
  isRotatedGqlFailure,
} from "./native-browser-atlas.js";

const embedded = [
  atlasSlice,
  atlasCleanList,
  atlasBytes,
  atlasUrl,
  atlasControlsOf,
  atlasEndpointsOf,
  atlasStoresOf,
  atlasBuild,
  atlasOf,
  atlasBoundValue,
  atlasKeyOf,
  atlasKeyed,
  atlasJoin,
  atlasDiffOf,
  atlasValidOp,
  atlasValidId,
  harvestGraphqlOf,
  harvestOneOf,
  isRotatedGqlFailure,
  atlasRefreshJson,
  atlasRefreshUrl,
  gqlRefreshCall,
  atlasViewportOf,
  atlasScriptResourcesOf,
];

export const browserAtlasApi = `
var ATLAS_MAX_BYTES = ${ATLAS_MAX_BYTES};
var ATLAS_MAX_TEXT_CHARS = ${ATLAS_MAX_TEXT_CHARS};
var ATLAS_MAX_TEXTS = ${ATLAS_MAX_TEXTS};
var ATLAS_MAX_HARVEST = ${ATLAS_MAX_HARVEST};
var ATLAS_MAX_DIFF = ${ATLAS_MAX_DIFF};
var ATLAS_MAX_VIEWPORT = ${ATLAS_MAX_VIEWPORT};
var OBJECT_KEYS = ${OBJECT_KEYS};
var ATLAS_CAPS_LADDER = ${JSON.stringify(ATLAS_CAPS_LADDER)};
var ATLAS_OP_NAME = ${String(ATLAS_OP_NAME)};
var ATLAS_QUERY_ID = ${String(ATLAS_QUERY_ID)};
var ATLAS_SHA256 = ${String(ATLAS_SHA256)};
var ATLAS_PAIR_FIRST = ${String(ATLAS_PAIR_FIRST)};
var ATLAS_PAIR_FIRST_MIN = ${String(ATLAS_PAIR_FIRST_MIN)};
var ATLAS_PAIR_SECOND = ${String(ATLAS_PAIR_SECOND)};
var ATLAS_PAIR_SECOND_MIN = ${String(ATLAS_PAIR_SECOND_MIN)};
var ATLAS_PATH_PAIR = ${String(ATLAS_PATH_PAIR)};
var ATLAS_HASH_FIRST = ${String(ATLAS_HASH_FIRST)};
var ATLAS_HASH_SECOND = ${String(ATLAS_HASH_SECOND)};
var ATLAS_GRAPHQL_WORD = ${String(ATLAS_GRAPHQL_WORD)};
var ATLAS_ROTATED_TEXT = ${String(ATLAS_ROTATED_TEXT)};
${embedded.map(String).join("\n")}
// The help('atlas') topic lives in code-api-help.ts baseTopics (the guidance contract counts
// topics there); this file only carries the calls it documents.
var __atlasBaseline = new Map(), __atlasSiteBaseline = new Map();
function __atlasKey(target) {
  if (typeof __key === 'function') return __key(target);
  return String(target && target.tabId !== undefined ? target.tabId : target);
}
async function __atlasTry(promise, fallback) { try { return await promise; } catch { return fallback; } }
// Page side: which framework/library markers are present. Keys and flags only, never values.
function __atlasFlagsCollect() {
  var w = window;
  var root = document.getElementById('__next') || document.getElementById('root') || (document.body && document.body.firstElementChild);
  var fiber = root ? Object.keys(root).some(function (k) { return k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$') || k.startsWith('__reactInternalInstance$'); }) : false;
  return {fiber: fiber, next: !!document.getElementById('__NEXT_DATA__') || !!w.__NEXT_DATA__, apolloGlobal: !!w.__APOLLO_CLIENT__};
}
function __atlasTopKeys(body) {
  var v = body;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (v && typeof v === 'object') {
    if (typeof v.text === 'string') { try { v = JSON.parse(v.text); } catch { return []; } }
    else if ('json' in v) v = v.json;
    else if ('value' in v) v = v.value;
  }
  if (Array.isArray(v)) v = v[0];
  if (!v || typeof v !== 'object') return [];
  var data = v.data && typeof v.data === 'object' && !Array.isArray(v.data) ? v.data : v;
  return Object.keys(data).slice(0, 8);
}
async function __atlasEndpoints(base) {
  if (!base.network || typeof base.network.list !== 'function') return [];
  var rows = await __atlasTry(base.network.list({quiet: true}), []);
  var list = Array.isArray(rows) ? rows : [];
  var seen = new Map();
  for (var row of list.slice(-160)) {
    var url = String((row && row.url) || '');
    if (!url) continue;
    var type = String((row && row.type) || '');
    var isApi = /^(Fetch|XHR)$/i.test(type) || /\\/(api|graphql)(\\/|$|\\?)/i.test(url) || /[?&](operationName|extensions)=/.test(url);
    if (!isApi) continue;
    var path = '';
    try { path = new URL(url).pathname; } catch { continue; }
    var method = String((row && row.method) || 'GET').toUpperCase();
    seen.set(method + ' ' + path, {method: method, path: path, id: row.id});
  }
  var entries = [...seen.values()].slice(-12);
  for (var entry of entries.slice(-5)) {
    if (!entry.id || !base.network.body) continue;
    var body = await __atlasTry(base.network.body(entry.id), undefined);
    var keys = __atlasTopKeys(body);
    if (keys.length) entry.keys = keys;
  }
  return entries.map(function (entry) { return {method: entry.method, path: entry.path, ...(entry.keys ? {keys: entry.keys} : {})}; });
}
async function __atlasGqlOps(base) {
  if (!base.network || typeof base.network.graphql !== 'function') return [];
  var ops = await __atlasTry(base.network.graphql({limit: 60}), []);
  var names = [];
  for (var op of Array.isArray(ops) ? ops : []) {
    var name = String((op && op.op) || '');
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= 10) break;
  }
  return names;
}
async function __atlasStores(base) {
  if (!base.state || typeof base.state.stores !== 'function') return [];
  var raw = await __atlasTry(base.state.stores(), null);
  var list = (raw && raw.stores) || [];
  var out = [];
  for (var store of list) {
    var keys = store && store.summary && Array.isArray(store.summary.keys) ? store.summary.keys : [];
    var kind = String((store && store.kind) || '');
    if (kind) out.push({kind: kind, keys: keys});
  }
  return out;
}
async function __atlasHeaderNames(base) {
  var names = new Set();
  if (typeof base.tokens === 'function') {
    var tokens = await __atlasTry(base.tokens(), null);
    for (var entry of (tokens && tokens.csrf) || []) if (entry && entry.name) names.add(String(entry.name).toLowerCase());
    for (var name of Object.keys((tokens && tokens.headers) || {})) names.add(name.toLowerCase());
  }
  return [...names].slice(0, 12);
}
async function __atlasCollect(base, target) {
  var glance = typeof base.glance === 'function' ? await __atlasTry(base.glance({maxControls: 16}), null) : null;
  var parts = await Promise.all([
    __atlasTry(base.inspect(__atlasFlagsCollect), null),
    __atlasEndpoints(base),
    __atlasGqlOps(base),
    __atlasStores(base),
    __atlasHeaderNames(base),
  ]);
  var flags = parts[0], endpoints = parts[1], gqlOps = parts[2], stores = parts[3], headers = parts[4];
  var fw = [];
  if (flags && flags.fiber) fw.push('react');
  if (flags && flags.next) fw.push('next');
  if (flags && flags.apolloGlobal && !fw.includes('apollo')) fw.push('apollo');
  for (var store of stores) if (store.kind && !fw.includes(store.kind)) fw.push(store.kind);
  return atlasOf({
    url: glance && glance.url,
    title: glance && glance.title,
    controls: glance && glance.controls,
    endpoints: endpoints,
    gqlOps: gqlOps,
    stores: stores,
    fw: fw,
    headers: headers,
  });
}
// Page side: the visible main-content items (headings, articles, feed rows) intersecting the
// viewport. Serialized by base.inspect like __atlasFlagsCollect; text only, bounded by the
// in-page cap and again by atlasViewportOf. This rides page.diff()'s baseline ONLY — atlas()
// never returns it, so the atlas byte budget is untouched, but scrolling a feed now diffs.
function __atlasViewportScan() {
  var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
  var selector = 'main h1, main h2, main h3, main h4, h1, h2, article, [role="article"], [role="feed"] > *, main li';
  // Open shadow roots are scanned too (web-component content is viewport content), and
  // ancestors dedupe by TEXT: the same row matching as li/div/article is one item.
  var nodes = [];
  var collect = function (root) {
    for (var found of root.querySelectorAll(selector)) nodes.push(found);
    for (var host of root.querySelectorAll('*')) if (host.shadowRoot) collect(host.shadowRoot);
  };
  collect(document);
  var items = [], seen = {};
  for (var node of nodes) {
    var rect = node.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) continue;
    var text = String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    if (!text) continue;
    var tag = String(node.tagName || '').toLowerCase();
    var key = tag + ':' + text.slice(0, 80);
    if (seen[text]) continue;
    seen[text] = true;
    items.push({key: key, tag: tag, text: text});
    if (items.length >= 40) break;
  }
  return {items: items};
}
async function __atlasViewportCollect(base) {
  if (!base || typeof base.inspect !== 'function') return [];
  var raw = await __atlasTry(base.inspect(__atlasViewportScan), null);
  return atlasViewportOf(raw);
}
// The diff snapshot: the budgeted atlas plus (when the page has visible main content) the
// viewport items. atlas() returns only the atlas part; diff() compares whole snapshots.
async function __atlasSnapshot(base, target, atlas) {
  var collected = atlas || await __atlasCollect(base, target);
  var viewport = await __atlasViewportCollect(base);
  return viewport.length ? Object.assign({}, collected, {viewport: viewport}) : collected;
}
async function __atlasPage(target, base) {
  var atlas = await __atlasCollect(base, target);
  __atlasBaseline.set(__atlasKey(target), JSON.parse(JSON.stringify(await __atlasSnapshot(base, target, atlas))));
  return atlas;
}
async function __atlasDiffPage(target, base) {
  var key = __atlasKey(target);
  var now = await __atlasSnapshot(base, target);
  var before = __atlasBaseline.get(key);
  __atlasBaseline.set(key, JSON.parse(JSON.stringify(now)));
  return atlasDiffOf(before, now);
}
// Loaded-chunk scanner: script bodies this tab already fetched (the HTTP cache answers), the
// same reads page.code.bundle makes. Bounded count and bytes; text is scanned in the sandbox
// and only the extracted pairs leave here.
async function __atlasChunkTexts(base) {
  if (!base.network || typeof base.network.list !== 'function' || typeof base.network.body !== 'function') return [];
  var rows = await __atlasTry(base.network.list({}), []);
  var list = (Array.isArray(rows) ? rows : []).filter(function (row) { return row && String(row.type || '') === 'Script' && row.id; });
  var texts = [], total = 0;
  for (var row of list.slice(-40)) {
    if (total > 6000000) break;
    var body = await __atlasTry(base.network.body(row.id), null);
    var text = typeof body === 'string' ? body : body && typeof body.text === 'string' && !body.truncated ? body.text : '';
    if (!text) continue;
    text = text.slice(0, ATLAS_MAX_TEXT_CHARS);
    texts.push([String(row.url || 'chunk'), text]);
    total += text.length;
  }
  return texts;
}
// Debugger.scriptParsed sources, best-effort: enabling Debugger announces scripts already
// loaded; sources are read bounded and the domain is left as found.
async function __atlasDebuggerTexts(base, target) {
  if (typeof __cdpStream !== 'function' || typeof base.cdp !== 'function' || !target) return [];
  var scripts = [];
  var stream;
  try {
    stream = __cdpStream(target, 'Debugger.scriptParsed', function (p) {
      if (p && p.scriptId && scripts.length < 60) scripts.push({id: String(p.scriptId), url: String(p.url || '')});
    });
    await stream.ready;
    await __atlasTry(base.cdp('Debugger.enable', {}), null);
    await new Promise(function (done) { setTimeout(done, 1200); });
    var texts = [], total = 0;
    for (var script of scripts.slice(0, 24)) {
      if (total > 6000000) break;
      var got = await __atlasTry(base.cdp('Debugger.getScriptSource', {scriptId: script.id}), null);
      if (!got || typeof got.scriptSource !== 'string') continue;
      var text = got.scriptSource.slice(0, ATLAS_MAX_TEXT_CHARS);
      texts.push([script.url || ('script:' + script.id), text]);
      total += text.length;
    }
    return texts;
  } catch { return []; }
  finally { if (stream) await __atlasTry(stream.stop(), null); }
}
// Cross-origin loaded chunks via CDP: Page.getResourceTree lists every resource the page
// already loaded (webpack bundles on abs.twimg.com, static.licdn.com, ...) with no CORS read,
// and Page.getResourceContent returns the body. Bounded count/bytes like the other sources;
// nothing is fetched, executed or sent anywhere — texts are scanned in the sandbox only.
async function __atlasResourceTexts(base, target) {
  if (typeof base.cdp !== 'function' || !target) return [];
  var tree = await __atlasTry(base.cdp('Page.getResourceTree', {}), null);
  var resources = atlasScriptResourcesOf(tree);
  var texts = [], total = 0;
  for (var resource of resources) {
    if (total > 6000000) break;
    var got = await __atlasTry(base.cdp('Page.getResourceContent', {frameId: resource.frameId, url: resource.url}), null);
    if (!got || got.base64Encoded || typeof got.content !== 'string') continue;
    var text = got.content.slice(0, ATLAS_MAX_TEXT_CHARS);
    if (!text) continue;
    texts.push([resource.url, text]);
    total += text.length;
  }
  return texts;
}
async function __atlasHarvest(base, target, options = {}) {
  var texts = [], seen = new Set();
  var addAll = function (batch) {
    for (var pair of batch || []) {
      var url = String(pair && pair[0] || '');
      if (url && seen.has(url)) continue;
      if (url) seen.add(url);
      texts.push(pair);
    }
  };
  if (options.debugger !== false) addAll(await __atlasDebuggerTexts(base, target));
  if (options.resources !== false) addAll(await __atlasResourceTexts(base, target));
  addAll(await __atlasChunkTexts(base));
  return {harvested: harvestGraphqlOf(texts, options.max), sources: texts.length};
}
// One-shot refresh for a GraphQL replay refusal (used by page.graphql.call): harvest while the
// page is warm, swap the fresh queryId/hash into the call, or undefined when nothing rotated.
async function __atlasTryRefresh(base, opName, callShape, failure) {
  try {
    if (!isRotatedGqlFailure(failure || {})) return undefined;
    var harvest = await __atlasHarvest(base, base && base.__pnTarget, {});
    var mapping = harvestOneOf(harvest.harvested || [], String(opName));
    return mapping ? gqlRefreshCall(callShape, mapping) : undefined;
  } catch { return undefined; }
}
function __atlasStable(value) {
  try { return JSON.stringify(value === undefined ? {} : value); } catch { return String(value); }
}
function __atlasBoundClone(value) {
  try {
    var text = JSON.stringify(value);
    if (text === undefined) return atlasBoundValue(value);
    if (text.length > 200000) {
      var parsed = JSON.parse(text);
      return Array.isArray(parsed) ? {array: parsed.length} : {keys: Object.keys(parsed || {}).slice(0, 30)};
    }
    return JSON.parse(text);
  } catch { return atlasBoundValue(String(value)); }
}
async function __atlasSiteDiff(op, params = {}, options = {}) {
  if (typeof __siteHostName !== 'function' || typeof siteMapper !== 'object' || !siteMapper) throw Error("SITE_UNKNOWN: name the site: site.diff(op, params, {site}) or open a tab first");
  var host = await __siteHostName(options.site);
  var result = await siteMapper.call(host, op, params || {});
  var key = 'site:' + host + ':' + String(op) + ':' + __atlasStable(params);
  var before = __atlasSiteBaseline.get(key);
  var now = __atlasBoundClone(result);
  __atlasSiteBaseline.set(key, now);
  return atlasDiffOf(before, now);
}
function __extendPageAtlas(target, base) {
  return Object.assign(base, {
    atlas: () => __atlasPage(target, base),
    diff: () => __atlasDiffPage(target, base),
    code: Object.freeze({...base.code, graphql: (options = {}) => __atlasHarvest(base, target, options || {})}),
  });
}
`;
