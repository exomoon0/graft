// Ops-solver vault helpers in browser code: page.captureSecret (a DOM-minted key straight into
// the vault, value never shown to code), page.selectFreeScopes (tick the free permission
// checkboxes, skip disabled/locked/paid), page.pinSignupDomain (hold vault answers to this
// site across an SSO redirect), and the vault namespace (verifyKey against a live endpoint,
// regeneratePassword on the deterministic fallback ladder). Evaluated in the same realm as
// code-api-page.ts; the page parts join through __extendPageOpsSolver like the other claws.

export const browserOpsSolverApi = `
function __extendPageOpsSolver(target, base) {
  return Object.assign(base, {
    // Reads the key/token from this page's DOM into the vault (bound to this site's registrable
    // domain) and returns {captured, handle, site} only: the value itself never reaches code.
    captureSecret: (options = {}) => __call({captureSecret: {target, ...(options && options.selector ? {selector: String(options.selector)} : {}), ...(options && options.name ? {name: String(options.name)} : {}), ...(options && options.handle ? {handle: String(options.handle)} : {})}}),
    // Ticks every free permission checkbox here, skipping disabled, locked and paid-tier scopes.
    selectFreeScopes: () => __call({selectFreeScopes: {target}}),
    // Pins this page's registrable domain as the signup domain before an SSO/IdP redirect.
    pinSignupDomain: () => __call({pinSignupDomain: {target}}),
  });
}
// The vault namespace for host-bound secret steps that need no tab of their own.
var vault = Object.freeze({
  // Presents the captured secret named handle to verifyUrl from the machine; sanitized status only.
  verifyKey: (handle, verifyUrl) => __call({verifyKey: {handle: String(handle), verifyUrl: String(verifyUrl)}}),
  // The deterministic password for (policy, seed, level) on the fallback ladder: level 0 is the
  // full policy, each higher level sheds an unrequired class; same inputs, same password.
  regeneratePassword: (policy = {}, seed, level) => __call({regeneratePassword: {policy: policy || {}, ...(seed !== undefined ? {seed: String(seed)} : {}), ...(level !== undefined ? {level: Number(level)} : {})}}),
  // page.captureSecret by selector, on the current page.
  captureFromSelector: (selector, options = {}) => {
    var current = globalThis.page;
    if (!current || typeof current.captureSecret !== 'function') throw Error('Use page.captureSecret({selector}) on the page first');
    return current.captureSecret({selector: String(selector), ...(options || {})});
  },
});
`;
