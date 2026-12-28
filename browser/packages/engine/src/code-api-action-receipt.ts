// An explicit, bounded single-action path. The observation and the postcondition are not
// evidence that the underlying write was safe to repeat. Existing action methods stay compatible.
export const browserActionReceiptApi = String.raw`
function __actionModal() {
  function shown(el) {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === 'visible' &&
      !el.closest('[inert],[aria-hidden="true"]');
  }
  const modals = Array.from(document.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"],[role="alertdialog"][aria-modal="true"]')).filter(shown);
  const outerNative = modals.filter(el => { try { return el.matches(':modal'); } catch { return false; } });
  const candidates = outerNative.length ? outerNative : modals;
  const leaves = candidates.filter(el => !candidates.some(other => el !== other && el.contains(other)));
  if (leaves.length !== 1) return {count: leaves.length};
  // A stable structural selector for this call. Native target resolution rechecks actionability.
  const trail = [];
  for (let el = leaves[0]; el && el.nodeType === 1; el = el.parentElement) {
    let pos = 1;
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) pos++;
    trail.unshift(el.localName + ':nth-child(' + pos + ')');
  }
  return {count: 1, selector: trail.join(' > ')};
}
function __checkedPageFact(expect) {
  if (expect.kind === 'url') {
    const url = new URL(location.href);
    return (url.origin + url.pathname).includes(expect.contains);
  }
  const els = Array.from(document.querySelectorAll(expect.selector)).filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible' &&
      !el.closest('[inert],[aria-hidden="true"]');
  });
  if (expect.kind === 'hidden') return els.length === 0;
  if (els.length !== 1) return false;
  if (expect.kind === 'visible') return true;
  const text = String(els[0].innerText || '');
  return expect.exact ? text.trim() === expect.contains.trim() : text.includes(expect.contains);
}
function __formatNetworkLine(network) {
  if (!network) return undefined;
  const count = Number(network.requests || 0);
  const failed = Array.isArray(network.failed) ? network.failed : [];
  const pending = Array.isArray(network.pending) ? network.pending : [];
  const errors = Array.isArray(network.pageErrors) ? network.pageErrors : [];
  const waited = Math.max(0, Math.round(Number(network.waitedMs || 0)));
  if (count === 0 && !failed.length && !errors.length) {
    return 'network: quiet (0 requests, ' + waited + 'ms)';
  }
  const short = (url) => {
    try { const u = new URL(url); return (u.pathname || '/') + u.search; }
    catch { return String(url || '').slice(0, 120); }
  };
  const parts = [
    network.settled
      ? 'network: waited ' + waited + 'ms for ' + count + ' req'
      : 'network: waited ' + waited + 'ms for ' + count + ' req (' + pending.length + ' pending: ' + pending.map(p => p.method + ' ' + short(p.url)).join(', ') + ')',
  ];
  if (failed.length) {
    parts.push('failed: ' + failed.map(f => f.method + ' ' + short(f.url) + ' ' + (f.status ?? f.error ?? 'failed')).join(', '));
  }
  if (errors.length) {
    parts.push('errors: ' + errors.join(' | '));
  }
  return parts.join('; ');
}
function __extractReceiptNetwork(result) {
  const net = result && result.receipt && result.receipt.network;
  if (!net || typeof net !== 'object') return undefined;
  return {
    waitedMs: Math.max(0, Math.round(Number(net.waitedMs || 0))),
    requests: Math.max(0, Math.floor(Number(net.requests || 0))),
    settled: Boolean(net.settled),
    pending: Array.isArray(net.pending) ? net.pending.slice(0, 5) : [],
    failed: Array.isArray(net.failed) ? net.failed.slice(0, 5) : [],
    pageErrors: Array.isArray(net.pageErrors) ? net.pageErrors.slice(0, 3) : [],
  };
}
async function __actionReceipt(target, action, options) {
  if (!action || !['click','fill','press'].includes(action.kind))
    throw Error('INVALID_INPUT: actionReceipt needs kind click, fill or press');
  if (action.kind === 'fill' && typeof action.value !== 'string')
    throw Error('INVALID_INPUT: fill needs a string value');
  if (action.kind === 'press' && !__pressKeys.includes(action.key))
    throw Error('INVALID_INPUT: press needs a named key');
  if (options.scope != null && options.scope !== 'activeDialog')
    throw Error('INVALID_INPUT: scope must be activeDialog');
  if (options.scope && (!action.target || typeof action.target.role !== 'string' ||
      typeof action.target.name !== 'string' || !action.target.name.trim()))
    throw Error('INVALID_INPUT: activeDialog requires target {role, name}');
  if (!options.scope && (typeof action.target !== 'string' || !action.target.trim()))
    throw Error('INVALID_INPUT: actionReceipt needs a selector or existing ref');
  const expect = options.expect;
  if (expect != null && (!['visible','hidden','text','url'].includes(expect.kind) ||
      (expect.kind !== 'url' && (typeof expect.selector !== 'string' || !expect.selector.trim())) ||
      (['text','url'].includes(expect.kind) && (typeof expect.contains !== 'string' || !expect.contains.trim()))))
    throw Error('INVALID_INPUT: expect needs {kind, selector} or {kind: "url", contains}');
  const timeout = options.timeoutMs ?? 1500;
  if (!Number.isFinite(timeout) || timeout < 100 || timeout > 15000)
    throw Error('INVALID_INPUT: timeoutMs must be 100 to 15000');
  const page = browser.page(target);
  // Check selector validity and pre-existing results before sending input. A pre-existing
  // success marker cannot prove this action did anything.
  const satisfiedBefore = expect != null && await page.peek(__checkedPageFact, expect);
  let locator;
  if (options.scope) {
    const scope = await page.peek(__actionModal);
    if (scope.count !== 1) throw Error('AMBIGUOUS_DIALOG: expected exactly one active dialog; no input sent');
    locator = page.locator(scope.selector).getByRole(action.target.role, {name: action.target.name, exact: true});
  } else locator = page.locator(action.target);
  const result = action.kind === 'click' ? await locator.click() :
    action.kind === 'fill' ? await locator.fill(action.value) : await locator.press(action.key);
  let verification = expect ? (satisfiedBefore ? 'preexisting' : 'unknown') : 'not_requested';
  if (expect && !satisfiedBefore) {
    const deadline = Date.now() + timeout;
    let read = false;
    do {
      try {
        const matched = await page.peek(__checkedPageFact, expect);
        read = true;
        if (matched) { verification = 'satisfied'; break; }
      } catch { /* can be between documents; do not resend the input */ }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await __sleep(Math.min(80, left));
    } while (Date.now() < deadline);
    if (verification === 'unknown' && read) verification = 'not_observed';
  }
  const network = __extractReceiptNetwork(result);
  const networkSummary = network ? __formatNetworkLine(network) : undefined;
  // No extra observation demand on the fastest path. The compact snapshot may reset after nav.
  let observation;
  if (options.observe !== false)
    observation = await page.snapshot({delta:true,pin:true,budget:1000}).catch(() => undefined);
  return { effect: result.effect || 'unverifiable', outcome: result.outcome,
    verification,
    ...(network ? { network, networkSummary } : {}),
    ...(observation ? {delta: observation.view, documentEpoch: observation.documentEpoch} : {}),
    ...(expect && verification !== 'satisfied' ? {next: 'Inspect the result before retrying. The input may have been delivered.'} : {}) };
}
`;
