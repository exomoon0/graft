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
  var COOKIE = /cookie|consent|gdpr|privacy (settings|choices|preferences)|we and our partners|personal data|tracking technologies|datenschutz|confidentialit[eé]|privacidad|privacyverklaring|pol[ií]tica de privacidad|クッキー|쿠키|プライバシー/i;
  var PROMO = /newsletter|subscribe|sign up (for|to get|and get)|join (our|the) (list|club|community)|% off|discount|coupon|special offer|limited time|download (our|the) app|get the app|open in (the )?app|(turn on|enable|allow) notifications|free shipping|don.t miss/i;
  var REJECTS = /^(reject|decline|deny|refuse|disagree|ablehnen|tout refuser|refuser|rechazar|rifiuta|rejeitar|recusar|weigeren|odrzu[cć]|отклонить|reddet)\b|reject all|decline all|alle ablehnen|tout refuser|rechazar todo|rifiuta tutto|rejeitar tudo|recusar tudo|alles weigeren|odrzu[cć] wszystko|отклонить все|t[uü]m[uü]n[uü] reddet|(necessary|essential|required) (cookies )?only|only (necessary|essential|required)|nur (notwendige|essenzielle|erforderliche)|continuer sans accepter|seulement (les )?(essentiels|n[eé]cessaires)|solo (las )?(necesarias|esenciales)|continuar sin aceptar|solo (i )?(necessari|essenziali)|continua senza accettare|apenas (os )?(necess[aá]rios|essenciais)|alleen noodzakelijke|tylko niezb[eę]dne|только необходимые|yaln[iı]zca gerekli|continue without (accepting|agreeing)|use necessary|すべて拒否|拒否|必須のみ|모두 거부|거부|필수만|全部拒绝|拒绝|仅必要/i;
  var NEUTRAL = /^(ok|okay|got it|i understand|understood|dismiss|close|schlie[ßs]en|fermer|cerrar|chiudi|fechar|sluiten|zamknij|закрыть|kapat|閉じる|닫기|关闭|\\u00d7|\\u2715|x)$/i;
  var CLOSE = /^(\\u00d7|\\u2715|x|close|no,? thanks.*|not now|maybe later|later|skip|dismiss|cancel|continue to (the )?(site|website)|stay on (the )?(website|site|web)|schlie[ßs]en|sp[aä]ter|nein,? danke.*|fermer|plus tard|non,? merci.*|cerrar|m[aá]s tarde|ahora no|chiudi|pi[uù] tardi|fechar|agora n[aã]o|sluiten|zamknij|закрыть|kapat|閉じる|닫기|关闭|取消)$/i;
  var ACCEPTS = /accept|agree|allow( all)?|got it|^ok(ay)?$|i understand|continue/i;
  // Never click controls that commit, pay, delete, submit, or make a binding decision.
  var HARD_DECIDES = /\\b(pay( now)?|purchase|buy( now)?|checkout|place order|complete order|submit|delete|remove|erase|transfer|wire|book( now)?|reserve|cancel (order|subscription|account|plan)|send( message| payment)?|bezahlen|kaufen|l[oö]schen|payer|acheter|supprimer|pagar|comprar|eliminar|borrar|paga|elimina|betalen|verwijderen)\\b|支払う|購入|削除|결제|구매|삭제|支付|购买|删除/i;
  var SOFT_DECIDES = /\\b(confirm|approve|authori[sz]e|sign in|log in|sign up|subscribe|save( changes)?|apply|proceed|best[aä]tigen|confirmer|confirmar|conferma|bevestigen|potwierd[zź]|подтвердить|onayla)\\b|確認|확인|确认/i;
  var isSubmitControl = (el) => {
    var tag = (el.tagName || '').toLowerCase();
    var type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
    if (type === 'submit') return true;
    if (tag === 'input' && String(el.type || '').toLowerCase() === 'submit') return true;
    if (tag === 'button' && !el.hasAttribute('type') && el.closest && el.closest('form')) return true;
    return false;
  };
  var isDecisiveControl = (el, allowConsentAccept) => {
    if (isSubmitControl(el)) return true;
    var text = clean((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '') + ' ' + (el.value || '') + ' ' + (el.getAttribute('title') || ''));
    if (HARD_DECIDES.test(text)) return true;
    if (!allowConsentAccept && SOFT_DECIDES.test(text)) return true;
    return false;
  };
  var hasProtectedControl = (layer) => {
    var busySel = '[aria-busy="true"],[data-wait-hold]';
    if ((layer.matches && layer.matches(busySel)) || (layer.querySelector && layer.querySelector(busySel))) return true;
    if (Array.isArray(arg.protectedSelectors)) {
      for (var ps of arg.protectedSelectors) {
        if (!ps || typeof ps !== 'string') continue;
        try { if (layer.matches && layer.matches(ps)) return true; if (layer.querySelector && layer.querySelector(ps)) return true; } catch {}
      }
    }
    return false;
  };
  var safePick = (el, allowConsentAccept) => el && !isDecisiveControl(el, allowConsentAccept);
  for (var selector of arg.accept ? ACCEPT.concat(REJECT) : REJECT) {
    var known = deep(selector).find((el) => shown(el) && safePick(el, !!arg.accept));
    if (known) return tag(known, 'cookie');
  }
  var area = innerWidth * innerHeight;
  var layers = deep('*').filter((el) => {
    if (el.matches('html,head,body,header,nav,[role=banner],[role=navigation]') || !shown(el)) return false;
    var modal = el.matches('[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open]');
    var r = el.getBoundingClientRect(), position = getComputedStyle(el).position;
    return modal || ((position === 'fixed' || position === 'sticky') && r.width * r.height > area * 0.04);
  });
  layers = layers.filter((el) => !layers.some((other) => other !== el && other.contains(el)));
  for (var layer of layers) {
    // Never close a dialog the agent is editing or that holds a control under wait.
    if (document.activeElement && layer.contains(document.activeElement) && document.activeElement.matches('input,textarea,select,[contenteditable="true"]')) continue;
    if (hasProtectedControl(layer)) continue;
    var text = clean(layer.innerText).slice(0, 1500);
    var kind = COOKIE.test(text) ? 'cookie' : PROMO.test(text) ? 'promo' : '';
    if (!kind) continue;
    var buttons = deep('button,[role=button],a,input[type=button]', layer).filter((el) => shown(el) && !isSubmitControl(el));
    var allowAccept = kind === 'cookie' && !!arg.accept;
    var safeButtons = buttons.filter((el) => !isDecisiveControl(el, allowAccept));
    var named = (pattern, list) => (list || safeButtons).find((b) => pattern.test(labelOf(b)) || pattern.test(clean(b.getAttribute('title') || '')));
    var closer = safeButtons.find((b) => /close|dismiss|schlie[ßs]en|fermer|cerrar|chiudi|fechar|sluiten|zamknij|закрыть|kapat|閉じる|닫기|关闭/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || ''));
    if (kind === 'cookie') {
      var pick = arg.accept ? named(ACCEPTS) || named(NEUTRAL) || closer : named(REJECTS) || named(NEUTRAL) || closer;
      if (pick) return tag(pick, 'cookie');
      return {kind, blocked: arg.accept ? 'no safe consent button (submit/decisive controls rejected)' : 'the cookie notice only offers to accept; page.overlays.dismiss({accept: true}) accepts it', text: text.slice(0, 120)};
    }
    var close = closer || named(CLOSE);
    if (close) return tag(close, 'promo');
    return {kind, blocked: 'no safe close button; try page.keyboard.press("Escape")', text: text.slice(0, 120)};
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
async function __overlayRound(target, accept, protectedSelectors) {
  var token = 'o' + (++__tagSeq), page = browser.page(target);
  var arg = protectedSelectors && protectedSelectors.length ? {token, accept, protectedSelectors} : {token, accept};
  // peek, not inspect: the same read in Graft's own world, which the vault-fill lock trusts, so
  // bu.clear() still closes a banner while a vault password sits in a sign-up field (Chess.com).
  var hit = await page.peek(__pageOverlay, arg);
  if (hit) return hit.blocked ? hit : {
    ...hit,
    act: () => page.locator('[data-v-a41c7e20="' + token + '"]').click(),
    cleared: () => __overlayCleared((fn, arg2) => page.peek(fn, arg2), token),
  };
  // Consent tools that live in their own iframe.
  for (var frame of await __otherFrames(target, __CONSENT_FRAMES)) {
    var inFrame = await frame.evaluate(__pageOverlay, arg).catch(() => null);
    if (inFrame && !inFrame.blocked) return {
      ...inFrame,
      act: () => frame.click('[data-v-a41c7e20="' + token + '"]'),
      cleared: () => __overlayCleared((fn, arg2) => frame.evaluate(fn, arg2), token),
    };
  }
  return null;
}
async function __dismissOverlays(target, options = {}) {
  var maxClicks = options.maxClicks == null ? 4 : Math.max(0, Math.min(6, Math.floor(Number(options.maxClicks) || 0)));
  var protectedSelectors = Array.isArray(options.protectedSelectors) ? options.protectedSelectors : undefined;
  var dismissed = [], left, previous = '';
  for (var round = 0; round < maxClicks; round++) {
    var hit = await __overlayRound(target, !!options.accept, protectedSelectors);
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
  if (!left && dismissed.length >= maxClicks && maxClicks > 0) {
    var remaining = await __overlayRound(target, !!options.accept, protectedSelectors);
    if (remaining) left = {kind: remaining.kind, why: 'click budget exhausted (' + maxClicks + ')', ...(remaining.text ? {text: remaining.text} : {})};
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
