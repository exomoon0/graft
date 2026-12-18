// browser.context(request): what the user has open and where they usually go, read in one call
// before guessing. The active tab, the other open tabs, the sites visited in the last two days,
// the sites used most (site memory, from history), and history and bookmark pages matching the
// request's words. With {sources, limit, since} it is the per-source lookup in code-api-recall.
// Evaluated in the code sandbox with the other APIs; no tab is attached.
export const browserContextApi = `
var __contextStop = new Set(['the','and','for','with','from','open','show','find','what','my','me','to','a','an','of','in','on','go','get','please','that','this','last','most']);
function __contextSafe(work) {
  return Promise.resolve(work).catch((error) => ({error: String(error && error.message || error)}));
}
function __contextHost(url) {
  try { return new URL(url).hostname.replace(/^www[.]/, ''); } catch { return ''; }
}
function __contextPage(item) {
  return {title: item.title, url: item.url, lastVisit: item.lastVisit, visits: item.visits};
}
// The whole request first; when nothing matches, each word on its own, most visited first.
async function __contextHistory(text, days) {
  var whole = await browser.history.search(text, {days, max: 15});
  if (whole.length) return whole.map(__contextPage);
  var words = text.toLowerCase().split(/[^a-z0-9.-]+/).filter((word) => word.length > 2 && !__contextStop.has(word));
  var seen = new Map();
  for (var word of words.slice(0, 5))
    for (var item of await browser.history.search(word, {days, max: 15}))
      if (!seen.has(item.url)) seen.set(item.url, item);
  return [...seen.values()].sort((a, b) => (b.visits || 0) - (a.visits || 0)).slice(0, 15).map(__contextPage);
}
async function __contextBookmarks(text) {
  var found = await browser.bookmarks.search(text, {max: 10});
  return found.filter((item) => item.url).map((item) => ({title: item.title, url: item.url}));
}
function __contextRecent(items) {
  var hosts = [];
  for (var item of Array.isArray(items) ? items : []) {
    var host = __contextHost(item.url);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts.slice(0, 15);
}
// Graft's own pages (chats, Manage) are not the user's browsing: another chat's tab is titled with
// that chat's prompt, and reading it as context steers this task into someone else's.
function __contextTabs(all) {
  if (!Array.isArray(all)) return {openTabs: all};
  var tabs = all.filter((tab) => tab.graftUi !== true);
  var active = tabs.find((tab) => tab.active && (__focusedWindowId === undefined || tab.windowId === __focusedWindowId)) || tabs.find((tab) => tab.active);
  return {
    activeTab: active ? {id: active.id, title: active.title, url: active.url} : null,
    openTabs: tabs.slice(0, 40).map((tab) => ({id: tab.id, title: tab.title, url: tab.url})),
    ...(tabs.length > 40 ? {moreTabs: tabs.length - 40} : {}),
  };
}
async function __context(request, options) {
  if (options && options.sources) return __recall(request, options);
  var text = String(request || '').trim();
  var days = options.days || 365;
  var [tabs, recent, top, history, bookmarks, identity] = await Promise.all([
    __contextSafe(browser.tabs()),
    __contextSafe(browser.history.search('', {days: 2, max: 300})),
    __contextSafe(browser.history.top({by: 'site', days: options.siteDays || 90, max: options.sites || 20})),
    text ? __contextSafe(__contextHistory(text, days)) : [],
    text ? __contextSafe(__contextBookmarks(text)) : [],
    typeof __connectionIdentity === 'function' ? __contextSafe(__connectionIdentity()) : {},
  ]);
  return {
    identity: identity && !identity.error ? identity : (typeof __connectionIdentity === 'function' ? await __connectionIdentity().catch(() => null) : null),
    ...__contextTabs(tabs),
    recentSites: Array.isArray(recent) ? __contextRecent(recent) : recent,
    topSites: top && top.groups ? top.groups.map((group) => ({site: group.key, visits: group.visits, lastVisit: group.lastVisit, top: group.top && group.top.url})) : top,
    ...(text ? {matches: {history, bookmarks}} : {}),
  };
}
// browser.article(url | {html, url}, {selector}): the page's article as clean Markdown with its
// title, byline, date, site and image, parsed by the extension's offscreen document; no tab.
async function __article(url, options = {}) {
  var source = url && typeof url === 'object' ? url : {url: String(url)};
  var html = source.html;
  var where = String(source.url || '');
  if (html === undefined) {
    var page = await browser.fetch(where, {as: 'text'});
    if (page.status >= 400) throw Error('ARTICLE_UNAVAILABLE: HTTP ' + page.status + ' from ' + where);
    html = String(page.text || '');
    where = page.url || where;
  }
  return __call({domParse: 'article', html: String(html).slice(0, 3000000), url: where, selector: options.selector || source.selector});
}
// browser.read(url | {url}, {static, selector, max, timeMs}): a whole page in one call. Rendered
// (the default) opens a background tab nobody sees, waits for the page to settle, reads it with
// page.read() and closes the tab; {static: true} reads one fetched HTML response with no tab.
// Returns {mode, url, finalUrl, title, markdown, text, words, chars, truncated, ms, notes}. The
// user's cookies apply in both modes, so a page they can open reads; a wall is reported, not
// bypassed.
async function __readUrl(url, options = {}) {
  var target = String(url && typeof url === 'object' ? (url.url || '') : url);
  var max = Math.max(1000, Math.min(200000, Number(options.max) || 40000));
  var started = Date.now();
  var clean = (value) => String(value == null ? '' : value);
  var words = (text) => String(text || '').split(/\\s+/).filter(Boolean).length;
  if (options.static) {
    var article = await __article(target, options.selector ? {selector: options.selector} : {});
    var md = clean(article && article.markdown);
    if (md.trim().slice(0, 5) === '%PDF-') throw Error('PDF_URL: ' + target + ' is a PDF. Read it in a tab (drop --static) or save it and use graft pdf inspect');
    var kept = md.slice(0, max);
    return {mode: 'static', url: target, finalUrl: target, title: clean(article && article.title),
      byline: clean(article && article.byline), published: clean(article && article.published),
      siteName: clean(article && article.siteName), markdown: kept, text: kept,
      words: Number(article && article.words) || words(md), chars: md.length,
      truncated: md.length > max, ms: Date.now() - started, notes: []};
  }
  var page = await browser.openTab(target, {new: true, present: false, background: true});
  try {
    var read = await page.read({max: max, timeMs: Number(options.timeMs) || 30000,
      ...(options.selector ? {selector: options.selector} : {})});
    var markdown = clean(read && read.markdown), mode = 'rendered';
    // A PDF tab has no Markdown; its own text is still readable.
    if (!markdown.trim() && page.pdfText) {
      var pdf = await page.pdfText().catch(() => '');
      if (String(pdf || '').trim()) { markdown = String(pdf); mode = 'pdf'; }
    }
    // page.url() is a callable string: it returns the address synchronously (or undefined while
    // a wall is loading), never a promise, so .catch on it crashed the whole read on a
    // challenge wall. Read it as a value, with the requested URL as the fallback.
    var finalUrl = String((await Promise.resolve().then(() => page.url()).catch(() => '')) || target);
    var title = clean(read && read.title) || (await page.title().catch(() => ''));
    var fullText = clean(read && read.text) || markdown;
    var textCut = markdown.length > max || fullText.length > max || !!(read && read.textTruncated);
    var keptMarkdown = markdown.slice(0, max);
    var keptText = fullText.slice(0, max);
    return {mode: mode, url: target, finalUrl: finalUrl, title: title, byline: '', published: '',
      siteName: __contextHost(finalUrl), markdown: keptMarkdown,
      text: keptText, words: words(fullText),
      chars: markdown.length,
      truncated: textCut,
      ms: Date.now() - started, notes: (read && read.notes) || []};
  } finally {
    await page.close().catch(() => {});
  }
}
// browser.oembed(url, {maxwidth}): a link's preview card; known providers directly, any other
// page by its own oEmbed link. null when the link has none.
async function __oembed(url, options = {}) {
  var target = String(url);
  var endpoint = await __call({domParse: 'oembed', url: target, maxwidth: options.maxwidth});
  if (!endpoint) {
    var page = await browser.fetch(target, {as: 'text'});
    endpoint = await __call({domParse: 'oembed', url: target, html: String(page.text || '').slice(0, 200000)});
  }
  if (!endpoint) return null;
  var answer = await browser.fetch(endpoint);
  return answer.status < 400 && answer.json ? {url: target, ...answer.json} : null;
}
`;
