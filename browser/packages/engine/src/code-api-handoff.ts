// browser.handoff(tab, {bind, publicUrl, ttlSeconds}) opens the same single-use interactive
// /handoff/<token> viewer as `graft handoff <tabId>`, straight from browser_code/MCP. It pauses
// agent dispatch on that tab until Hand Back (or stop/expiry), and returns the daemon's structured
// receipt (link/url, expiry, bind/mode, tab identity). The link carries a single-use token: never
// log or store it beyond giving it to the person who will open it.
export const browserHandoffApi = `
async function __browserHandoff(tab, options = {}) {
  var tabId = __tabId(tab);
  if (tabId === undefined) throw Error('INVALID_TARGET: browser.handoff needs a tab id or a tab from browser.tabs()');
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw Error('INVALID_INPUT: browser.handoff options must be an object');
  var allowed = {bind: true, publicUrl: true, ttlSeconds: true, reconnectGraceSeconds: true};
  for (var key of Object.keys(options)) if (!allowed[key]) throw Error('INVALID_INPUT: browser.handoff does not accept option ' + JSON.stringify(key));
  var request = {tabHandoff: 'start', tabId: tabId};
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
browser = Object.freeze(Object.assign({}, browser, {handoff: __browserHandoff}));
`;
