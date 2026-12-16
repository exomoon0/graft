// browser.parkTab(tab?): park (discard from memory) one owned, idle background tab; Chrome keeps
// the tab and its URL, and the next interaction revives it in the background. Accepts a tab id,
// a listed tab, a page or nothing (the working tab). An active, pinned, audible, protected or
// borrowed tab is refused with a reason. browser.parkIdleTabs() runs the idle park now.
export const browserParkApi = `
browser = Object.freeze(Object.assign({}, browser, {
  parkTab: (tab, options = {}) => {
    var id = tab === undefined ? (typeof __lastTarget !== 'undefined' && __lastTarget ? __lastTarget.tabId : undefined) : __tabId(tab);
    if (id === undefined) throw Error('INVALID_TARGET: browser.parkTab needs a tab id or a tab from browser.tabs()');
    return __call({tabs: 'park', tabId: id, options});
  },
  parkIdleTabs: (options = {}) => __call({tabs: 'parkIdle', options}),
}));
`;
