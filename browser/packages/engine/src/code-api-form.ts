// Typed form extraction and one-call fill: page.form() lists the visible, enabled forms on the
// page as typed fields with their current values, like page.controls but grouped by form and
// carrying the submit control. page.fillForm matches keys to those fields by name first, then by
// label, refuses an ambiguous key before anything is filled, scrolls each field into view, and
// submits through a ladder (see __submitLadder): an element click, then - only when that click
// provably changed nothing - a coordinate pointer click at the control's centre, then a structured
// error. Nothing here runs until called. Page-side functions are self-contained because inspect
// serializes them alone, so the label and visibility rules below restate page.controls' own rules
// rather than calling them.

export interface TypedFormOption {
  value: string;
  label: string;
  selected?: boolean;
  checked?: boolean;
  disabled?: boolean;
}

export interface TypedFormField {
  name: string;
  id?: string;
  label: string;
  labelSource: string;
  type: string;
  tag: string;
  currentValue: string | boolean;
  value?: string;
  checked?: boolean;
  placeholder?: string;
  required?: boolean;
  group?: string;
  options?: TypedFormOption[];
  selected?: string[];
  selector?: string;
  hidden?: boolean;
  disabled?: boolean;
}

export interface TypedFormSubmit {
  text: string;
  name?: string;
  type: string;
  tag: string;
  disabled: boolean;
  selector?: string;
}

export interface TypedForm {
  selector: string | null;
  id?: string;
  name?: string;
  action?: string;
  method?: string;
  where?: string;
  fields: TypedFormField[];
  submit: TypedFormSubmit | null;
}

export const browserFormApi = `
// Zero-change window for the submit ladder, stated once here and in help('forms'): after a click,
// poll every 150 ms for up to this long (options.zeroChangeMs, clamped 250..10000). Zero change
// means all of: same URL, same DOM fingerprint (hash and length of the document's outer HTML, first
// 256 KiB hashed), no new network request, and no confirmed/opened-tab/dialog evidence on the
// click's own result. Only a proven zero change earns the coordinate fallback, so a slow submit is
// never sent twice.
var __FORM_ZERO_MS = 1500;
// Page-side: visible forms with typed fields, piercing open shadow roots (closed roots stay
// invisible), in one pass. Label precedence, first hit wins: aria-labelledby, aria-label, an
// associated or wrapping <label>, a non-native control's own text, placeholder, title, a short
// preceding sibling's text, then the name attribute. A field counts only when it is shown (a real
// box, not display:none or visibility:hidden; a styled checkbox whose label is shown counts) and
// enabled (not disabled, aria-disabled, or inside inert); {hidden, disabled} include the rest,
// flagged. input[type=hidden] is never a field. Fields outside any <form> group as one entry with
// selector null and where 'no form', matching page.forms(). A form with no fields and no submit
// control is skipped, so a hidden or empty form never appears.
function __pageFormCollect(arg) {
  var clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  var cut = (s, n) => { s = clean(s); return s.length > n ? s.slice(0, n - 1) + '\\u2026' : s; };
  var esc = (s) => typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/["\\\\]/g, '\\\\$&');
  var deepAll = (selector) => {
    var roots = [document], out = [];
    while (roots.length) {
      var root = roots.shift();
      out.push(...[...root.querySelectorAll(selector)].filter((el) => !el.closest('[data-v-7f3a2c1e]')));
      for (var el of root.querySelectorAll('*')) if (el.shadowRoot && !el.closest('[data-v-7f3a2c1e]')) roots.push(el.shadowRoot);
    }
    return out;
  };
  var shown = (el) => {
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    var s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none') return false;
    // A display:none ancestor renders nothing below it, whatever the box stub or subtree says.
    for (var node = el.parentElement; node; node = node.parentElement) if (getComputedStyle(node).display === 'none') return false;
    return true;
  };
  var visible = (el) => shown(el) || Boolean(el.labels && [...el.labels].some(shown));
  var disabledOf = (el) => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]') ||
    (el.closest('fieldset[disabled]') && !el.closest('legend')));
  var ownText = (el) => el.innerText || el.textContent || '';
  var byId = (el, id) => { var root = el.getRootNode(); return (root.getElementById && root.getElementById(id)) || document.getElementById(id); };
  var roleOf = (el) => {
    var explicit = (el.getAttribute('role') || '').split(' ')[0];
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || 'text').toLowerCase();
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'button') return 'button';
    if (tag === 'input') {
      if (['button','submit','reset','image'].includes(type)) return 'button';
      if (type === 'hidden') return '';
      if (['checkbox','radio','file','color'].includes(type)) return type;
      return {range: 'slider', number: 'spinbutton', search: 'searchbox'}[type] || 'textbox';
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    return '';
  };
  var labelled = (el) => {
    var ids = el.getAttribute('aria-labelledby');
    var named = ids ? clean(ids.split(' ').map((id) => { var n = byId(el, id); return n ? ownText(n) : ''; }).join(' ')) : '';
    if (named) return {label: cut(named, 120), source: 'aria-labelledby'};
    if (el.getAttribute('aria-label')) return {label: cut(el.getAttribute('aria-label'), 120), source: 'aria-label'};
    var labels = el.labels ? clean([...el.labels].map(ownText).join(' ')) : '';
    if (!labels && el.closest('label')) labels = clean(ownText(el.closest('label')));
    if (labels) return {label: cut(labels, 120), source: 'label'};
    var role = roleOf(el);
    if (!['INPUT','SELECT','TEXTAREA'].includes(el.tagName) && clean(ownText(el)) && ['textbox','searchbox','spinbutton','slider','combobox','listbox','checkbox','radio','switch'].includes(role))
      return {label: cut(ownText(el), 120), source: 'text'};
    if (el.getAttribute('placeholder')) return {label: cut(el.getAttribute('placeholder'), 120), source: 'placeholder'};
    if (el.getAttribute('title')) return {label: cut(el.getAttribute('title'), 120), source: 'title'};
    var before = el.previousElementSibling && clean(ownText(el.previousElementSibling));
    if (before && before.length < 80) return {label: before, source: 'preceding'};
    var fallback = el.getAttribute('name') || el.id || '';
    return fallback ? {label: cut(fallback, 80), source: 'name'} : {label: '', source: 'none'};
  };
  var selectorOf = (el) => {
    if (el.id) return '#' + esc(el.id);
    // No id: the full ancestor path, so the selector names this one element (#login button vs
    // #survey button) instead of every first-of-type button on the page.
    var parts = [], node = el;
    while (node && node.tagName) {
      var parent = node.parentElement;
      var index = parent ? [...parent.children].filter((kid) => kid.tagName === node.tagName).indexOf(node) + 1 : 1;
      parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
      node = parent;
    }
    return parts.join(' > ');
  };
  var groupOf = (el) => {
    var set = el.closest('fieldset'), legend = set && set.querySelector('legend');
    if (legend) return cut(ownText(legend), 80);
    var group = el.parentElement && el.parentElement.closest('[role=radiogroup],[role=group]');
    return group ? cut(group.getAttribute('aria-label') || '', 80) : '';
  };
  var typeOf = (el) => {
    if (el.tagName === 'SELECT') return 'select';
    if (el.tagName === 'TEXTAREA') return 'textarea';
    if (el.tagName === 'INPUT') return (el.type || 'text').toLowerCase();
    var role = roleOf(el);
    return {spinbutton: 'number', slider: 'range', searchbox: 'search'}[role] || role || 'text';
  };
  var optionLabel = (o) => cut(o.label || o.text || ownText(o), 120);
  var fieldOf = (el) => {
    var type = typeOf(el), tag = el.tagName.toLowerCase();
    var named = labelled(el);
    var out = {name: el.getAttribute('name') || el.id || '', label: named.label, labelSource: named.source, type, tag, selector: selectorOf(el)};
    if (el.id) out.id = el.id;
    var placeholder = el.getAttribute('placeholder');
    if (placeholder) out.placeholder = cut(placeholder, 120);
    if (el.required || el.hasAttribute('required') || el.getAttribute('aria-required') === 'true') out.required = true;
    var group = groupOf(el);
    if (group) out.group = group;
    if (!visible(el)) out.hidden = true;
    if (disabledOf(el)) out.disabled = true;
    if (tag === 'select') {
      out.options = [...el.options].map((o) => ({value: o.value, label: optionLabel(o), ...(o.selected ? {selected: true} : {}), ...(o.disabled ? {disabled: true} : {})}));
      out.selected = [...el.options].filter((o) => o.selected).map(optionLabel);
      out.currentValue = cut(el.value || '', 300);
    } else if (type === 'radio') {
      out.value = String(el.value);
      out.checked = el.checked !== undefined ? Boolean(el.checked) : el.hasAttribute('checked');
      out.currentValue = out.checked ? String(el.value) : '';
    } else if (type === 'checkbox' || roleOf(el) === 'switch') {
      out.checked = el.checked !== undefined ? Boolean(el.checked) : el.hasAttribute('checked') || el.getAttribute('aria-checked') === 'true';
      out.currentValue = out.checked;
      if (el.value && el.value !== 'on') out.value = String(el.value);
    } else if (type === 'password') {
      // A live password is never handed back: its length is the current value, as page.controls does.
      out.currentValue = el.value ? '[' + el.value.length + ' characters, hidden]' : '';
    } else if (type === 'file') {
      out.currentValue = cut([...(el.files || [])].map((f) => f.name).join(', '), 300);
    } else if (el.isContentEditable) {
      out.currentValue = cut(el.innerText || el.textContent || '', 300);
    } else if ('value' in el) {
      out.currentValue = cut(el.value == null ? '' : el.value, 300);
    } else {
      out.currentValue = cut(ownText(el), 300);
    }
    var role = roleOf(el);
    if (tag !== 'select' && (role === 'combobox' || role === 'listbox')) {
      var controls = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
      var list = controls ? byId(el, controls.split(' ')[0]) : (role === 'listbox' ? el : document);
      var items = list ? [...list.querySelectorAll('[role=option]')] : [];
      if (items.length) out.options = items.slice(0, 40).map((o) => ({value: o.getAttribute('data-value') || o.getAttribute('value') || cut(ownText(o), 120), label: cut(ownText(o), 120), ...(o.getAttribute('aria-selected') === 'true' ? {selected: true} : {})}));
      if (out.currentValue === undefined || out.currentValue === '') out.currentValue = cut(el.value != null ? el.value : ownText(el), 300);
    }
    return out;
  };
  var submitText = (el) => {
    var labelledSubmit = labelled(el);
    if (el.tagName === 'INPUT' || el.tagName === 'BUTTON') {
      var own = el.tagName === 'INPUT' ? el.value : ownText(el);
      if (clean(own)) return cut(own, 120);
    }
    return labelledSubmit.label;
  };
  var entries = new Map(), order = [];
  var entryFor = (form) => {
    if (!entries.has(form)) {
      var entry = form ? {
        selector: selectorOf(form),
        ...(form.id ? {id: form.id} : {}),
        ...(form.getAttribute('name') ? {name: form.getAttribute('name')} : {}),
        ...(form.action || form.getAttribute('action') ? {action: String(form.action || form.getAttribute('action')).slice(0, 300)} : {}),
        method: (form.getAttribute('method') || form.method || 'get').toLowerCase(),
        fields: [], submit: null,
      } : {selector: null, where: 'no form', fields: [], submit: null};
      entries.set(form, entry);
      order.push(entry);
    }
    return entries.get(form);
  };
  var FIELD_TAGS = 'input,select,textarea,[role=textbox],[role=searchbox],[role=spinbutton],[role=slider],[role=combobox],[role=listbox],[role=checkbox],[role=radio],[role=switch],[contenteditable]';
  var seenFields = new Set();
  for (var el of deepAll(FIELD_TAGS)) {
    if (seenFields.has(el)) continue;
    seenFields.add(el);
    var role = roleOf(el), type = typeOf(el);
    if (el.tagName === 'INPUT' && ['hidden','submit','button','reset','image'].includes(type)) continue;
    if (el.isContentEditable && el.parentElement && el.parentElement.isContentEditable) continue;
    if (!role && !['INPUT','SELECT','TEXTAREA'].includes(el.tagName)) continue;
    if (!arg.includeHidden && !visible(el)) continue;
    if (!arg.includeDisabled && disabledOf(el)) continue;
    var form = el.form || el.closest('form') || null;
    var entry = entryFor(form);
    entry.fields.push(fieldOf(el));
  }
  // Radios in one form under one name are one choice: every radio carries the whole option list.
  for (var entry2 of order) {
    var radioGroups = new Map();
    for (var field of entry2.fields) {
      if (field.type !== 'radio' || !field.name) continue;
      if (!radioGroups.has(field.name)) radioGroups.set(field.name, []);
      radioGroups.get(field.name).push({value: field.value || '', label: field.label || field.value || '', ...(field.checked ? {checked: true} : {})});
    }
    for (var field2 of entry2.fields) if (field2.type === 'radio' && field2.name && radioGroups.has(field2.name)) field2.options = radioGroups.get(field2.name);
  }
  var SUBMITS = 'button,input[type=submit],input[type=button],input[type=image],[role=button]';
  for (var entry3 of order) {
    var form3 = [...entries].find((pair) => pair[1] === entry3)[0];
    var inScope = (el) => {
      if (!visible(el) && !arg.includeHidden) return false;
      var owner = el.form || el.closest('form') || null;
      return form3 ? owner === form3 : !owner;
    };
    var pool = deepAll(SUBMITS).filter(inScope);
    var rankOf = (el) => {
      var enabled = !disabledOf(el);
      if (el.tagName === 'INPUT' && el.type === 'submit') return enabled ? 0 : 4;
      if (el.tagName === 'BUTTON' && (el.type === 'submit' || !el.getAttribute('type')) && form3) return enabled ? 1 : 5;
      if (el.tagName === 'INPUT' && el.type === 'image') return enabled ? 2 : 6;
      return enabled ? 3 : 7;
    };
    pool.sort((a, b) => rankOf(a) - rankOf(b));
    var pick = pool[0];
    if (pick) entry3.submit = {
      text: submitText(pick),
      ...(pick.getAttribute('name') ? {name: pick.getAttribute('name')} : {}),
      type: pick.tagName === 'INPUT' ? (pick.type || 'submit').toLowerCase() : (pick.getAttribute('type') || (form3 ? 'submit' : 'button')).toLowerCase(),
      tag: pick.tagName.toLowerCase(),
      disabled: disabledOf(pick),
      selector: selectorOf(pick),
    };
    if (entry3.fields.length > 200) entry3.fields.length = 200;
  }
  return order.filter((entry) => entry.fields.length || entry.submit).slice(0, 50);
}
// Page-side: the submit ladder's before/after fingerprint. The hash covers the document's outer
// HTML (capped at 256 KiB), so an attribute or structure change counts even when text and length
// do not move; the typed current values are not in outer HTML, which is why the snapshot is taken
// after filling, right before the click.
function __formSnapshotPage() {
  var root = document.documentElement ? document.documentElement.cloneNode(true) : null;
  if (root) for (var overlay of root.querySelectorAll('[data-v-7f3a2c1e]')) overlay.remove();
  var html = root ? root.outerHTML || '' : '';
  var slide = html.slice(0, 262144), hash = 5381;
  for (var i = 0; i < slide.length; i++) hash = ((hash * 33) ^ slide.charCodeAt(i)) >>> 0;
  return {url: location.href, hash: hash.toString(36), htmlLen: html.length, textLen: document.body ? (document.body.innerText || '').length : 0};
}
// Page-side: scroll the first match (through open shadow roots) to the centre, then report its
// centre and whether that centre is inside the viewport. Null when nothing matches.
function __formTouch(arg) {
  var clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  var roots = [document], found = null;
  while (roots.length && !found) {
    var root = roots.shift();
    found = root.querySelector(arg.css);
    if (!found) for (var el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  if (!found) return null;
  if (found.scrollIntoView) found.scrollIntoView({block: 'center', inline: 'center'});
  var r = found.getBoundingClientRect();
  var x = r.left + r.width / 2, y = r.top + r.height / 2;
  return {x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height),
    inViewport: Boolean(r.width && r.height && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight),
    text: cutText(found)};
  function cutText(el) { var t = clean(el.innerText || el.value || el.textContent || ''); return t.length > 80 ? t.slice(0, 79) + '\\u2026' : t; }
}
// Normalized key for form matching: case, spacing and _/- separators never decide a field, so
// user_email, user-email and "User Email" are the same key.
function __formNorm(s) {
  return String(s == null ? '' : s).trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\\s+/g, ' ');
}
// One fillForm key against the extracted fields (each carrying formIndex and formSelector), in
// precedence order: exact name, normalized name, normalized label, then a normalized partial match
// over label, name and placeholder (skipped with {exact: true}). The first step with hits decides:
// one hit fills, several hits are ambiguous and the caller refuses before filling anything. Radios
// sharing a name in one form are one field: a string value picks its option, true or false picks
// none and is ambiguous.
function __resolveFormField(fields, key, value, exact) {
  var want = String(key), wantNorm = __formNorm(key);
  var steps = [
    (f) => String(f.name || '').trim().toLowerCase() === want.trim().toLowerCase() && want.trim() !== '',
    (f) => wantNorm !== '' && __formNorm(f.name) === wantNorm,
    (f) => wantNorm !== '' && __formNorm(f.label) === wantNorm,
  ];
  if (!exact) steps.push((f) => wantNorm !== '' && __formNorm([f.label, f.name, f.placeholder].filter(Boolean).join(' ')).includes(wantNorm));
  for (var step of steps) {
    var hits = fields.filter(step);
    if (!hits.length) continue;
    var oneRadioGroup = hits.length > 1 && hits.every((f) => f.type === 'radio' && f.name && f.name === hits[0].name && f.formIndex === hits[0].formIndex);
    if (oneRadioGroup) {
      if (typeof value === 'string' || typeof value === 'number') {
        var picked = hits.filter((f) => __formNorm(f.value) === __formNorm(value) || __formNorm(f.label) === __formNorm(value));
        if (picked.length === 1) return {status: 'one', field: picked[0], radioValue: String(picked[0].value)};
        if (picked.length > 1) return {status: 'ambiguous', candidates: picked};
        return {status: 'badvalue', candidates: hits};
      }
      return {status: 'ambiguous', candidates: hits};
    }
    return hits.length === 1 ? {status: 'one', field: hits[0]} : {status: 'ambiguous', candidates: hits};
  }
  return {status: 'none'};
}
// Zero change, the ladder's rule stated at __FORM_ZERO_MS: the click's own result shows no
// confirmed evidence and no opened tab, dialog or request, and the snapshots agree on URL, DOM
// fingerprint and request count.
function __zeroChanged(before, after, clickResult) {
  if (clickResult) {
    if (clickResult.effect === 'confirmed' || clickResult.effect === 'opened_tab') return false;
    if (clickResult.tab || (clickResult.popups && clickResult.popups.length)) return false;
    if (clickResult.dialogs && clickResult.dialogs.length) return false;
    if (clickResult.receipt && clickResult.receipt.requests && clickResult.receipt.requests.length) return false;
    if (clickResult.receipt && clickResult.receipt.dialog) return false;
    if (clickResult.receipt && clickResult.receipt.download) return false;
  }
  if (!before || !after) return true;
  if (before.url !== after.url) return false;
  if (before.hash !== after.hash || before.htmlLen !== after.htmlLen) return false;
  if (typeof before.requests === 'number' && typeof after.requests === 'number' && after.requests > before.requests) return false;
  return true;
}
// Poll snapshots until the change shows or the window runs out. deps.sleep and deps.intervalMs are
// injectable so the ladder's sequence is unit-testable with no browser.
async function __pollFormChange(deps, before, clickResult, windowMs) {
  var sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  var deadline = Date.now() + Math.max(0, Number(windowMs) || 0);
  var after = before;
  for (;;) {
    if (!__zeroChanged(before, after, clickResult)) return {changed: true, after};
    if (Date.now() >= deadline) return {changed: false, after};
    await sleep(Math.min(deps.intervalMs || 150, Math.max(1, deadline - Date.now())));
    after = await deps.snapshot();
  }
}
// The submit ladder, with its browser calls injected: click the element, poll the zero-change
// window, and only on a proven zero change click the centre by coordinates. A second zero change
// is a structured error, never a faked success; a submit that already changed the page is never
// resent, so nothing submits twice.
async function __submitLadder(deps, windowMs) {
  var before = await deps.snapshot();
  var first = await deps.clickElement();
  var mid = await __pollFormChange(deps, before, first, windowMs);
  if (mid.changed) return {via: 'element', attempts: 1};
  var second = await deps.clickCoordinate();
  var after = await __pollFormChange(deps, mid.after, second, windowMs);
  if (after.changed) return {via: 'coordinate', attempts: 2};
  throw Error('FORM_SUBMIT_NO_RESPONSE: submitting ' + JSON.stringify(String(deps.label || 'submit')) + ' changed nothing twice: no navigation, request or DOM change within ' +
    Math.round(Number(windowMs) || __FORM_ZERO_MS) + ' ms of the element click, and none within the same window of a coordinate pointer click at its centre. ' +
    'The control may rely on a legacy handler (for example a javascript:void(0) handler) that only responds to trusted legacy events the page did not turn into a change. ' +
    'Nothing was submitted twice and no success is claimed; look at the page before retrying.');
}
async function __formListPage(target, options = {}) {
  var forms = await browser.page(target).inspect(__pageFormCollect, {includeHidden: !!options.hidden, includeDisabled: !!options.disabled});
  forms = Array.isArray(forms) ? forms : [];
  if (options.selector) forms = forms.filter((f) => f.selector === options.selector);
  else if (options.id) forms = forms.filter((f) => f.id === options.id);
  else if (options.name) forms = forms.filter((f) => f.name === options.name);
  return forms;
}
async function __formSnapshotFull(target) {
  var pageSnap = await browser.page(target).inspect(__formSnapshotPage).catch(() => null);
  var requests = null;
  try {
    var list = await browser.page(target).network.list({});
    requests = (Array.isArray(list) ? list : (list && list.entries) || []).length;
  } catch {}
  return {...(pageSnap || {}), requests};
}
async function __formCentre(target, selector) {
  return browser.page(target).inspect(__formTouch, {css: selector}).catch(() => null);
}
// The submit half of page.fillForm. submit as a button name keeps the old role-name click;
// submit: true uses the extracted form's own submit descriptor (its text, selector and disabled
// state), scoped by options.form (selector, id or name) or the first form that has one. In a
// frame the click stays a single element click; the ladder runs in the main document, where the
// coordinate fallback's centre is in the page's own viewport coordinates.
async function __formSubmit(target, options) {
  var started = Date.now();
  var windowMs = Math.min(10000, Math.max(250, Number(options.zeroChangeMs ?? options.submitWindowMs) || __FORM_ZERO_MS));
  if (options.frame) {
    var spec = typeof options.submit === 'string' ? {role: 'button', name: String(options.submit), frame: options.frame} : null;
    if (!spec) {
      var frame = await __batchFrame(target, options.frame);
      var collected = await frame.evaluate(__pageFormCollect, {}).catch(() => []);
      var chosenFrame = (Array.isArray(collected) ? collected : []).find((f) => f.submit);
      if (!chosenFrame || !chosenFrame.submit) throw Error('FORM_SUBMIT_NOT_FOUND: no form in that frame has a submit control; await page.form() in that frame lists them');
      if (chosenFrame.submit.disabled) throw Error('FORM_SUBMIT_DISABLED: submit ' + JSON.stringify(chosenFrame.submit.text || '') + ' is disabled; nothing was submitted');
      spec = chosenFrame.submit.selector ? {css: chosenFrame.submit.selector, frame: options.frame} : {role: 'button', name: chosenFrame.submit.text, frame: options.frame};
    }
    var foundFrame = await __batchFind(target, {target: spec});
    var doneFrame = __batchDone(await __batchAct(target, foundFrame, 'click'), 'click', foundFrame);
    return {via: 'element', attempts: 1, label: doneFrame.clicked || String(options.submit), effect: doneFrame.effect || 'unverifiable', ms: Date.now() - started};
  }
  var targetSpec, described = null;
  if (typeof options.submit === 'string') targetSpec = {role: 'button', name: String(options.submit)};
  else {
    var forms = await __formListPage(target, {});
    var wanted = options.form ? forms.filter((f) => f.selector === options.form || f.id === options.form || f.name === options.form) : forms;
    var chosen = wanted.find((f) => f.submit && !f.submit.disabled) || wanted.find((f) => f.submit) || null;
    if (!chosen) throw Error('FORM_SUBMIT_NOT_FOUND: no visible form has a submit control; await page.form() lists forms and their submit controls');
    described = chosen.submit;
    if (described.disabled) throw Error('FORM_SUBMIT_DISABLED: submit ' + JSON.stringify(described.text || '') + ' in form ' + JSON.stringify(chosen.selector || chosen.name || chosen.id || '') + ' is disabled; nothing was submitted');
    targetSpec = described.selector ? {css: described.selector} : {role: 'button', name: described.text};
  }
  var found = await __batchFind(target, {target: targetSpec});
  var label = (found.control && (found.control.label || found.control.text)) || (described && described.text) || String(options.submit);
  await __formCentre(target, found.selector).catch(() => null);
  var firstResult = null, secondResult = null;
  var deps = {
    label,
    intervalMs: 150,
    snapshot: () => __formSnapshotFull(target),
    clickElement: async () => { firstResult = await __batchAct(target, found, 'click'); return firstResult; },
    clickCoordinate: async () => {
      var centre = await __formCentre(target, found.selector);
      if (!centre || !centre.inViewport)
        throw Error('FORM_SUBMIT_NO_RESPONSE: submitting ' + JSON.stringify(label) + ' changed nothing after the element click, and its centre is not in the viewport for the coordinate pointer click (' + (centre ? centre.x + ',' + centre.y : 'not measured') + '); nothing was submitted twice and no success is claimed');
      secondResult = await browser.page(target).clickAt(centre.x, centre.y);
      return secondResult;
    },
  };
  var ladder = await __submitLadder(deps, windowMs);
  var chosenResult = ladder.via === 'element' ? firstResult : secondResult;
  return {via: ladder.via, attempts: ladder.attempts, label, effect: (chosenResult && chosenResult.effect) || 'confirmed', ms: Date.now() - started};
}
// A scanned fillForm control: its shape chooses fill, select or check, all against its own tag.
function __fieldStep(hit, value, human) {
  var control = hit.control, role = control.role;
  var action = ['checkbox', 'switch', 'radio'].includes(role) ? (value === false ? 'uncheck' : 'check')
    : role === 'combobox' || role === 'listbox' ? 'select' : 'fill';
  return {
    action,
    target: {css: hit.selector},
    ...(action === 'fill' ? {value: String(value)} : action === 'select' ? {value} : {}),
    ...(human ? {human: true} : {}),
    field: true,
    ready: {token: hit.token, selector: hit.selector, controlSelector: hit.controlSelector, control},
  };
}
async function __batchReady(target, op) {
  if (!op.ready.frame) await __formCentre(target, op.ready.selector).catch(() => null);
  if (op.action === 'check' || op.action === 'uncheck') return __batchCheck(target, op, op.ready);
  if (op.action === 'select') return __batchSelect(target, op, op.ready);
  return __batchDone(await __batchAct(target, op.ready, 'fill', op.value, op), 'fill', op.ready);
}
// One fillForm field with no scan hit: find it (by name first, then label or placeholder), then
// the control's own shape decides the action.
async function __batchField(target, op) {
  var found;
  try { found = await __batchFind(target, {...op, timeout: op.timeout ?? 4000}); }
  catch (error) {
    if (!/TARGET_NOT_FOUND/.test(String(error.message)) || op.target.label == null) throw error;
    var placeholder = {...op.target, placeholder: op.target.label};
    delete placeholder.label;
    found = await __batchFind(target, {...op, target: placeholder, timeout: 300});
  }
  if (!found.frame) await __formCentre(target, found.selector).catch(() => null);
  var role = found.control.role;
  if (['checkbox', 'switch', 'radio'].includes(role)) {
    var want = op.value !== false;
    return __batchCheck(target, {...op, action: want ? 'check' : 'uncheck'}, found);
  }
  if (found.control.role === 'combobox' || found.control.role === 'listbox') return __batchSelect(target, {...op, action: 'select'}, found);
  return __batchDone(await __batchAct(target, found, 'fill', op.value, op), 'fill', found);
}
// page.fillForm({name_or_label: value}, {submit, expect, exact, frame, human|pace:'human'}): the
// typed one-call fill. Keys resolve against page.form()'s fields by name first, then normalized
// label (see __resolveFormField); an ambiguous or option-less key refuses before anything is
// filled. Each hit is tagged in one scan and acted on through the proven fill, select and check
// paths, scrolled into view first; {human: true} (or pace: 'human') types at a human pace on those
// fills. submit is a button name (the old form) or true for the form's own extracted submit
// control, run through __submitLadder in the main document. expect is a text to wait for or a
// '/path' URL part, checked after the submit as before.
async function __fillFormTyped(target, values, options = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw Error('page.fillForm takes {name or label: value}, e.g. {Email: "a@b.c", Country: "India", "I agree": true}; await page.form() lists the fields');
  var started = Date.now(), entries = Object.entries(values);
  var human = options.human === true || options.pace === 'human';
  var exact = options.exact ? {exact: true} : {};
  var specFor = (key, resolved) => ({
    label: key,
    ...(resolved && resolved.field && resolved.field.name ? {name: resolved.field.name} : {}),
    ...(resolved && resolved.radioValue ? {value: resolved.radioValue} : {}),
    ...exact,
  });
  var steps = [];
  if (!options.frame) {
    var resolutions = entries.map(() => null);
    var extracted = await __formListPage(target, {}).catch(() => null);
    if (extracted) {
      var flat = [];
      extracted.forEach((form, formIndex) => form.fields.forEach((field) => flat.push({...field, formIndex, formSelector: form.selector})));
      entries.forEach(([key, value], index) => { resolutions[index] = __resolveFormField(flat, key, value, !!options.exact); });
      entries.forEach(([key, value], index) => {
        var res = resolutions[index];
        if (res && res.status === 'ambiguous')
          throw Error('FORM_FIELD_AMBIGUOUS: ' + JSON.stringify(key) + ' matches ' + res.candidates.length + ' fields (' +
            res.candidates.map((c) => (c.label || c.name || '') + (c.name ? ' [' + c.name + ']' : '')).join('; ') +
            '); nothing was filled. Use a field name or a more specific label, or {exact: true}');
        if (res && res.status === 'badvalue') {
          var candidates = (res.candidates || []).map((c) => ({value: String(c.value ?? ''), label: String(c.label ?? '')}));
          var err = Error('FORM_NO_OPTION: option_not_found: ' + JSON.stringify(String(value)) + ' is not one of the options for ' + JSON.stringify(key) + ' (' +
            candidates.map((c) => c.value || c.label).join(' | ') + '); nothing was filled');
          err.code = 'option_not_found';
          err.data = {options: candidates};
          throw err;
        }
        if (res && res.status === 'one' && res.field) {
          var f = res.field;
          if (f.readOnly === true) {
            var roErr = Error('read_only: ' + JSON.stringify(key) + ' is read-only; nothing was filled');
            roErr.code = 'read_only';
            throw roErr;
          }
          if (Array.isArray(value) && f.tag === 'select' && f.multiple !== true) {
            var nmErr = Error('not_multiple: ' + JSON.stringify(key) + ' does not accept multiple values; nothing was filled');
            nmErr.code = 'not_multiple';
            throw nmErr;
          }
          if (f.tag === 'select' && Array.isArray(f.options) && f.options.length && !Array.isArray(value)) {
            var wantNorm = __formNorm(value);
            var okOpt = f.options.some((o) => __formNorm(o.value) === wantNorm || __formNorm(o.label) === wantNorm);
            if (!okOpt) {
              var sCands = f.options.map((o) => ({value: String(o.value ?? ''), label: String(o.label ?? '')}));
              var oErr = Error('FORM_NO_OPTION: option_not_found: ' + JSON.stringify(String(value)) + ' is not one of the options for ' + JSON.stringify(key) + ' (' +
                sCands.map((c) => c.value || c.label).join(' | ') + '); nothing was filled');
              oErr.code = 'option_not_found';
              oErr.data = {options: sCands};
              throw oErr;
            }
          }
        }
      });
    }
    var specs = entries.map(([key], index) => specFor(key, resolutions[index]));
    var scanned = await browser.page(target).inspect(__pageControls, {mode: 'findMany', token: 'ff' + (++__tagSeq), finds: specs});
    entries.forEach(([label, value], index) => {
      var hit = scanned && scanned[index];
      if (hit && hit.count > 1) {
        browser.page(target).inspect(__pageControls, {mode: 'cleanup'}).catch(() => {});
        throw Error('FORM_FIELD_AMBIGUOUS: ' + JSON.stringify(label) + ' matches ' + hit.count + ' fields (' + (hit.matches || []).join('; ') + '); nothing was filled. Use a field name or a more specific label, or {exact: true}');
      }
      steps.push(hit && hit.count === 1 ? __fieldStep(hit, value, human)
        : {action: 'fill', target: specFor(label, resolutions[index]), value, field: true, ...(human ? {human: true} : {})});
    });
  } else for (var [flabel, fvalue] of entries)
    steps.push({action: 'fill', target: {label: flabel, frame: options.frame, ...exact}, value: fvalue, field: true, ...(human ? {human: true} : {})});
  var result = {ok: true, effect: 'unverifiable', steps: []};
  if (steps.length) result = await __batch(target, steps, {pace: typeof options.pace === 'number' ? options.pace : undefined, __checked: true});
  var effects = result.steps.map((step) => step.effect);
  if (options.submit) {
    var submitted = await __formSubmit(target, options);
    result.steps.push({id: String(result.steps.length + 1), action: 'submit', clicked: submitted.label, via: submitted.via, attempts: submitted.attempts, effect: submitted.effect, label: 'Submit ' + JSON.stringify(submitted.label), ms: submitted.ms});
    effects.push(submitted.effect);
    result.effect = __worstEffect(effects);
    result.submit = {via: submitted.via, attempts: submitted.attempts, effect: submitted.effect, label: submitted.label};
  }
  if (options.expect != null) {
    var urlExpect = String(options.expect).startsWith('/');
    var expectAt = Date.now();
    if (urlExpect) {
      var urlResult = await __batchUrl(target, {expect: options.expect});
      result.steps.push({id: String(result.steps.length + 1), action: 'readUrl', url: urlResult.url, effect: 'confirmed', label: 'Read', ms: Date.now() - expectAt});
      result.expect = {url: urlResult.url};
      effects.push('confirmed');
    } else {
      result.expect = await __waitText(target, String(options.expect), options.timeout ?? 10000);
      effects.push('confirmed');
    }
    result.effect = __worstEffect(effects);
  } else {
    result.changed = await bu.state({target, final: true});
  }
  result.ms = Date.now() - started;
  return result;
}
`;
