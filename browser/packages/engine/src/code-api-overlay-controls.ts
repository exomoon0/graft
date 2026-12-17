// Page-side overlay and gate controls (page.overlays.dismiss, page.enterSite), evaluated in the
// same realm as code-api-controls.ts. Spliced into browserControlsApi verbatim, so the realm
// source is unchanged.
export const browserOverlayControlsApi = `// Page-side: a cookie notice or a promotion covering the page, and the button that closes it
// (reject or close first), tagged for a real click. Dialogs that read as neither are left alone.
function __pageOverlay(arg) {
  var clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  var shown = (el) => { var r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; var s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  var deep = (selector, start) => {
    var roots = [start || document], out = [];
    while (roots.length) {
      var root = roots.shift();
      if (root.matches && root.matches(selector)) out.push(root);
      out.push(...root.querySelectorAll(selector));
      for (var el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    return out;
  };
  var labelOf = (el) => clean(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('title') || '').slice(0, 60);
  var tag = (el, kind) => {
    for (var old of deep('[data-v-a41c7e20]')) old.removeAttribute('data-v-a41c7e20');
    el.setAttribute('data-v-a41c7e20', arg.token);
    return {kind, label: labelOf(el) || el.id || el.className};
  };
  var REJECT = ['#onetrust-reject-all-handler', '.ot-pc-refuse-all-handler', '#CybotCookiebotDialogBodyButtonDecline', '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll',
    '#didomi-notice-disagree-button', '[data-testid="uc-deny-all-button"]', '.qc-cmp2-summary-buttons button[mode="secondary"]', '.osano-cm-denyAll', '.cky-btn-reject',
    '#cookiescript_reject', '.cmplz-deny', '.fc-cta-do-not-consent', 'button[data-cookiebanner="accept_only_essential_button"]', '#W0wltc', '.sp_choice_type_REJECT_ALL', '#truste-consent-required'];
  var ACCEPT = ['#onetrust-accept-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#didomi-notice-agree-button', '[data-testid="uc-accept-all-button"]',
    '.qc-cmp2-summary-buttons button[mode="primary"]', '.osano-cm-accept-all', '.cky-btn-accept', '.cmplz-accept', '.fc-cta-consent', '#L2AGLb', '#truste-consent-button', '.sp_choice_type_11'];
  for (var selector of arg.accept ? ACCEPT.concat(REJECT) : REJECT) {
    var known = deep(selector).find(shown);
    if (known) return tag(known, 'cookie');
  }
  var COOKIE = /cookie|consent|gdpr|privacy (settings|choices|preferences)|we and our partners|personal data|tracking technologies/i;
  var PROMO = /newsletter|subscribe|sign up (for|to get|and get)|join (our|the) (list|club|community)|% off|discount|coupon|special offer|limited time|download (our|the) app|get the app|open in (the )?app|(turn on|enable|allow) notifications|free shipping|don.t miss/i;
  var REJECTS = /^(reject|decline|deny|refuse|disagree)\\b|reject all|decline all|(necessary|essential|required) (cookies )?only|only (necessary|essential|required)|continue without (accepting|agreeing)|use necessary/i;
  var NEUTRAL = /^(ok|okay|got it|i understand|understood|dismiss|close|\\u00d7|\\u2715|x)$/i;
  var CLOSE = /^(\\u00d7|\\u2715|x|close|no,? thanks.*|not now|maybe later|later|skip|dismiss|cancel|continue to (the )?(site|website)|stay on (the )?(website|site|web))$/i;
  var ACCEPTS = /accept|agree|allow( all)?|got it|^ok(ay)?$|i understand|continue/i;
  var area = innerWidth * innerHeight;
  var layers = deep('*').filter((el) => {
    if (el.matches('html,head,body,header,nav,[role=banner],[role=navigation]') || !shown(el)) return false;
    var modal = el.matches('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open]');
    var r = el.getBoundingClientRect(), position = getComputedStyle(el).position;
    return modal || ((position === 'fixed' || position === 'sticky') && r.width * r.height > area * 0.04);
  });
  layers = layers.filter((el) => !layers.some((other) => other !== el && other.contains(el)));
  for (var layer of layers) {
    var text = clean(layer.innerText).slice(0, 1500);
    var kind = COOKIE.test(text) ? 'cookie' : PROMO.test(text) ? 'promo' : '';
    // Never close a dialog the agent is typing into.
    if (!kind || (kind === 'promo' && layer.contains(document.activeElement) && document.activeElement.matches('input,textarea'))) continue;
    var buttons = deep('button,[role=button],a,input[type=button],input[type=submit]', layer).filter(shown);
    var named = (pattern) => buttons.find((b) => pattern.test(labelOf(b)) || pattern.test(clean(b.getAttribute('title') || '')));
    var closer = buttons.find((b) => /close|dismiss/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || ''));
    if (kind === 'cookie') {
      var pick = arg.accept ? named(ACCEPTS) || named(NEUTRAL) || closer : named(REJECTS) || named(NEUTRAL) || closer;
      if (pick) return tag(pick, 'cookie');
      return {kind, blocked: 'the cookie notice only offers to accept; page.overlays.dismiss({accept: true}) accepts it', text: text.slice(0, 120)};
    }
    var close = closer || named(CLOSE);
    if (close) return tag(close, 'promo');
    return {kind, blocked: 'no close button; try page.keyboard.press("Escape")', text: text.slice(0, 120)};
  }
  return null;
}
var __CONSENT_FRAMES = /consent|cmp|sourcepoint|privacy-mgmt|cookie|trustarc|didomi|usercentrics/i;
// A click only takes effect once the page's renderer has run the handler it registered. Reading the
// page after a fixed nap is a race: on a slow runner the click has landed but the banner is still
// in the DOM, so the same control is mistaken for one that "did not close it". Wait for the tagged
// control to actually leave the DOM instead, bounded so a genuinely dead click still settles.
// Named, and read with page.peek, so the vault-fill lock knows it as Graft's own read (it says
// only whether the tagged control is still there).
function __overlayPresent(t) {
  return !!document.querySelector('[data-v-a41c7e20="' + t + '"]');
}
async function __overlayCleared(evaluate, token, timeoutMs = 3000) {
  var deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    var present = await evaluate(__overlayPresent, token).catch(() => false);
    if (!present) return true;
    await __sleep(100);
  }
  return false;
}
async function __overlayRound(target, accept) {
  var token = 'o' + (++__tagSeq), page = browser.page(target);
  // peek, not inspect: the same read in Graft's own world, which the vault-fill lock trusts, so
  // bu.clear() still closes a banner while a vault password sits in a sign-up field (Chess.com).
  var hit = await page.peek(__pageOverlay, {token, accept});
  if (hit) return hit.blocked ? hit : {
    ...hit,
    act: () => page.locator('[data-v-a41c7e20="' + token + '"]').click(),
    cleared: () => __overlayCleared((fn, arg) => page.peek(fn, arg), token),
  };
  // Consent tools that live in their own iframe.
  for (var frame of await __otherFrames(target, __CONSENT_FRAMES)) {
    var inFrame = await frame.evaluate(__pageOverlay, {token, accept}).catch(() => null);
    if (inFrame && !inFrame.blocked) return {
      ...inFrame,
      act: () => frame.click('[data-v-a41c7e20="' + token + '"]'),
      cleared: () => __overlayCleared((fn, arg) => frame.evaluate(fn, arg), token),
    };
  }
  return null;
}
async function __dismissOverlays(target, options = {}) {
  var dismissed = [], left, previous = '';
  for (var round = 0; round < 4; round++) {
    var hit = await __overlayRound(target, !!options.accept);
    if (!hit) break;
    if (hit.blocked) { left = {kind: hit.kind, why: hit.blocked, text: hit.text}; break; }
    var key = hit.kind + ':' + hit.label;
    if (key === previous) { left = {kind: hit.kind, why: 'clicking ' + JSON.stringify(hit.label) + ' did not close it'}; break; }
    previous = key;
    await hit.act();
    dismissed.push({kind: hit.kind, clicked: hit.label});
    // Wait for this click's own effect, not a wall-clock nap, before looking for the next overlay.
    await hit.cleared();
  }
  return {dismissed, ...(left ? {left} : {})};
}

// Page-side: a gate layer (age, terms, region, enter) and its affirmative control, tagged like
// the cookie overlay so the engine can click it in the frame it was found in.
function __pageGate(arg) {
  var clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
  var shown = (el) => { var r = el.getBoundingClientRect(); var style = getComputedStyle(el); return r.width > 40 && r.height > 40 && style.visibility !== 'hidden' && style.display !== 'none'; };
  var tag = (el, kind) => {
    for (var old of document.querySelectorAll('[data-v-a41c7e20]')) old.removeAttribute('data-v-a41c7e20');
    el.setAttribute('data-v-a41c7e20', arg.token);
    return {gate: kind, label: clean(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 80)};
  };
  var area = innerWidth * innerHeight;
  var roots = [document];
  var layers = [];
  while (roots.length) {
    var root = roots.shift();
    layers.push(...root.querySelectorAll('*'));
    for (var node of root.querySelectorAll('*')) if (node.shadowRoot) roots.push(node.shadowRoot);
  }
  layers = layers.filter((el) => {
    if (el.matches('html,head,body,header,nav,[role=banner],[role=navigation]') || !shown(el)) return false;
    var modal = el.matches('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open]');
    var r = el.getBoundingClientRect(), position = getComputedStyle(el).position;
    return modal || ((position === 'fixed' || position === 'sticky') && r.width * r.height > area * 0.04);
  });
  layers = layers.filter((el) => !layers.some((other) => other !== el && other.contains(el)));
  for (var layer of layers) {
    var text = clean(layer.innerText).slice(0, 1500);
    var kind = __classifyGate(text);
    if (kind === 'none') continue;
    var buttons = [...layer.querySelectorAll('button,[role=button],a,input[type=button],input[type=submit]')].filter(shown);
    var labels = buttons.map((button) => clean(button.innerText || button.value || button.getAttribute('aria-label') || button.getAttribute('title') || ''));
    var index = __pickAffirmative(labels);
    if (index < 0) return {gate: kind, blocked: 'no affirmative control (labels: ' + labels.slice(0, 6).join(' | ') + ')', text: text.slice(0, 140)};
    return tag(buttons[index], kind);
  }
  return null;
}
var __GATE_FRAMES = /age|gate|consent|cmp|privacy|region|country|enter|intro|splash|welcome/i;
async function __gateRound(target) {
  var token = 'g' + (++__tagSeq), page = browser.page(target);
  var hit = await page.inspect(__pageGate, {token});
  if (hit) return hit.blocked ? hit : {...hit, act: () => page.locator('[data-v-a41c7e20="' + token + '"]').click()};
  for (var frame of await __otherFrames(target, __GATE_FRAMES)) {
    var inFrame = await frame.evaluate(__pageGate, {token}).catch(() => null);
    if (inFrame) return inFrame.blocked ? inFrame : {...inFrame, act: () => frame.click('[data-v-a41c7e20="' + token + '"]')};
  }
  return null;
}
// Detects the gate, clicks the affirmative control (never sign-in, paid or leave), and says what
// it clicked. What was clicked is recorded in the site's pack, so the next session starts knowing.
async function __enterSite(target, options = {}) {
  var handled = [], left;
  for (var round = 0; round < 3; round++) {
    var hit = await __gateRound(target);
    if (!hit) break;
    if (hit.blocked) { left = {gate: hit.gate, why: hit.blocked, text: hit.text}; break; }
    await hit.act();
    handled.push({gate: hit.gate, clicked: hit.label});
    await __sleep(400);
  }
  var last = handled[handled.length - 1];
  var result = {gate: last ? last.gate : 'none', clicked: last ? last.clicked : null, handled, ...(left ? {left} : {})};
  if (last) {
    try { await __call({learn: {url: await browser.page(target).url(), gate: last.gate, clicked: last.clicked}}); } catch {}
  }
  return result;
}`;
