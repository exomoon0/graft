// browser.handoff(tab, {bind, publicUrl, ttlSeconds}) opens the same single-use interactive
// /handoff/<token> viewer as `graft handoff <tabId>`, straight from browser_code/MCP. It pauses
// agent dispatch on that tab until Hand Back (or stop/expiry), and returns the daemon's structured
// receipt (link/url, expiry, bind/mode, tab identity). browser.handoff({kind: "auth", site,
// account}) opens one unified auth card whose human click is the approval for active-session
// carryover or manual sign-in. The link carries a single-use token: never log or store it beyond
// giving it to the person who will open it.
export const browserHandoffApi = `
async function __browserHandoff(tab, options = {}) {
  var auth = false;
  var tabInput = tab;
  if (tab && typeof tab === 'object' && !Array.isArray(tab) && tab.kind === 'auth') {
    auth = true;
    tabInput = tab.tab !== undefined ? tab.tab : tab.tabId;
    options = tab;
  } else if (options && typeof options === 'object' && !Array.isArray(options) && options.kind === 'auth') {
    auth = true;
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw Error('INVALID_INPUT: browser.handoff options must be an object');
  var request = {tabHandoff: 'start'};
  if (auth) {
    var authAllowed = {kind: true, site: true, account: true, tab: true, tabId: true, bind: true, publicUrl: true, ttlSeconds: true, reconnectGraceSeconds: true};
    for (var authKey of Object.keys(options)) if (!authAllowed[authKey]) throw Error('INVALID_INPUT: browser.handoff does not accept option ' + JSON.stringify(authKey));
    if (typeof options.site !== 'string' || !options.site.trim()) throw Error('INVALID_INPUT: browser.handoff site must be a non-empty string');
    if (typeof options.account !== 'string' || !options.account.trim()) throw Error('INVALID_INPUT: browser.handoff account must be a non-empty string');
    request.kind = 'auth';
    request.site = options.site.trim();
    request.account = options.account.trim();
    var authTabId = options.tabId !== undefined ? __tabId(options.tabId) : options.tab !== undefined ? __tabId(options.tab) : undefined;
    if ((options.tabId !== undefined || options.tab !== undefined) && authTabId === undefined) throw Error('INVALID_TARGET: browser.handoff tab must be a tab id or a tab from browser.tabs()');
    if (authTabId !== undefined) request.tabId = authTabId;
  } else {
    var tabId = __tabId(tabInput);
    if (tabId === undefined) throw Error('INVALID_TARGET: browser.handoff needs a tab id or a tab from browser.tabs()');
    var allowed = {bind: true, publicUrl: true, ttlSeconds: true, reconnectGraceSeconds: true, focus: true};
    for (var key of Object.keys(options)) if (!allowed[key]) throw Error('INVALID_INPUT: browser.handoff does not accept option ' + JSON.stringify(key));
    request.tabId = tabId;
    if (options.focus !== undefined) {
      if (!options.focus || typeof options.focus !== 'object' || Array.isArray(options.focus)) throw Error('INVALID_INPUT: browser.handoff focus must be an object');
      request.focus = options.focus;
    }
  }
  for (var field of ['bind', 'publicUrl']) {
    if (options[field] !== undefined) {
      if (typeof options[field] !== 'string' || !options[field].trim()) throw Error('INVALID_INPUT: browser.handoff ' + field + ' must be a non-empty string');
      request[field] = options[field].trim();
    }
  }
  for (var timing of ['ttlSeconds', 'reconnectGraceSeconds']) {
    if (options[timing] !== undefined) {
      if (typeof options[timing] !== 'number' || !Number.isFinite(options[timing])) throw Error('INVALID_INPUT: browser.handoff ' + timing + ' must be a finite number');
      if (timing === 'ttlSeconds' && (options[timing] < 5 || options[timing] > 3600)) throw Error('INVALID_INPUT: browser.handoff ttlSeconds must be between 5 and 3600 seconds');
      if (timing === 'reconnectGraceSeconds' && (options[timing] < 0 || options[timing] > 3600)) throw Error('INVALID_INPUT: browser.handoff reconnectGraceSeconds must be between 0 and 3600 seconds');
      request[timing] = options[timing];
    }
  }
  var info = await __call({browserInfo: true}).catch(() => ({})) || {};
  var browserId = info.clientInstanceId || (Array.isArray(info.clientInstanceIds) ? info.clientInstanceIds[0] : undefined);
  if (browserId) request.browser = browserId;
  var receipt = await __call(request);
  if (!receipt || typeof receipt !== 'object' || typeof receipt.url !== 'string' || !receipt.url) throw Error('HANDOFF_FAILED: the daemon did not return a hand-off link');
  return receipt;
}
__browserHandoff.list = () => __call({tabHandoff: 'list'});
__browserHandoff.stop = (id) => {
  if (typeof id !== 'string' || !id.trim()) throw Error('INVALID_INPUT: browser.handoff.stop needs a hand-off id');
  return __call({tabHandoff: 'stop', id: id.trim()});
};
__browserHandoff.revoke = (id) => {
  if (typeof id !== 'string' || !id.trim()) throw Error('INVALID_INPUT: browser.handoff.revoke needs a hand-off id');
  return __call({tabHandoff: 'revoke', id: id.trim()});
};
__browserHandoff.outcome = (id) => {
  if (typeof id !== 'string' || !id.trim()) throw Error('INVALID_INPUT: browser.handoff.outcome needs a hand-off id');
  return __call({tabHandoff: 'outcome', id: id.trim()});
};
browser = Object.freeze(Object.assign({}, browser, {handoff: __browserHandoff}));
`;
