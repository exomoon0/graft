// Forms and page furniture in browser code: page.controls (every field's full state),
// page.form/page.fillForm (typed form extraction and the one-call fill, code-api-form.ts),
// page.batch (several steps in one call, each target matched exactly once, ending in a check),
// page.overlays.dismiss (cookie banners and pop-ups, rejecting first), page.enterSite (age,
// terms, region and "click to enter" gates, clicking the affirmative control),
// page.media.inspect (what is playing) and page.challenges (bot checks, captchas, blocks and
// sign-in walls, also noted in bu.state). Page-side functions are self-contained: they run
// through page.inspect or a frame's evaluate, so they cannot call anything outside themselves.
import { affirmativeIndex, classifyGate } from "./gates.js";
import { optionPickSource } from "./option-match.js";

export const browserControlsApi = `
// Gate classification is the same pure function the unit tests cover; it is injected here so the
// page side and the tests cannot drift.
var __classifyGate = ${classifyGate};
var __pickAffirmative = ${affirmativeIndex};
// Page-side. mode 'list': controls with their state. mode 'find': the one element a batch target
// names, tagged with data-v-a41c7e20 so the engine acts on it. mode 'select': picks options in a
// native select. mode 'popup': whether an ARIA combobox is open or aria-disabled. mode 'pick':
// the visible option inside aria-controls. Open shadow roots are searched; iframes are the caller's job.
function __pageControls(arg) {
  var clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  var cut = (s, n) => { s = clean(s); return s.length > n ? s.slice(0, n - 1) + '\\u2026' : s; };
  var SELECTOR = 'input,select,textarea,button,a[href],[role],[contenteditable]';
  var FIELDS = ['checkbox','radio','switch','combobox','listbox','slider','spinbutton','textbox','searchbox','file','color'];
  var ACTIONS = ['button','link','tab','menuitem','menuitemcheckbox','menuitemradio','option','treeitem'];
  // Graft's own overlay (the orb, the hand-off card) is not the page: fillForm never reads it.
  var deep = (selector) => {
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
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  // Styled checkboxes hide the real input and show its label.
  var visible = (el) => shown(el) || Boolean(el.labels && [...el.labels].some(shown));
  var roleOf = (el) => {
    var explicit = (el.getAttribute('role') || '').split(' ')[0];
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || 'text').toLowerCase();
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'button') return 'button';
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'input') {
      if (['button','submit','reset','image'].includes(type)) return 'button';
      if (type === 'hidden') return '';
      if (['checkbox','radio','file','color'].includes(type)) return type;
      return {range: 'slider', number: 'spinbutton', search: 'searchbox'}[type] || 'textbox';
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    return '';
  };
  var byId = (el, id) => { var root = el.getRootNode(); return (root.getElementById && root.getElementById(id)) || document.getElementById(id); };
  var ownText = (el) => el.innerText || el.textContent || '';
  var labelOf = (el) => {
    var ids = el.getAttribute('aria-labelledby');
    var named = ids ? clean(ids.split(' ').map((id) => { var n = byId(el, id); return n ? ownText(n) : ''; }).join(' ')) : '';
    if (named) return cut(named, 120);
    if (el.getAttribute('aria-label')) return cut(el.getAttribute('aria-label'), 120);
    var labels = el.labels ? clean([...el.labels].map(ownText).join(' ')) : '';
    if (labels) return cut(labels, 120);
    var role = roleOf(el);
    if (el.tagName !== 'INPUT' && (ACTIONS.includes(role) || ['checkbox','radio','switch'].includes(role)) && clean(ownText(el))) return cut(ownText(el), 120);
    if (el.tagName === 'INPUT' && ['submit','button','reset'].includes(el.type) && el.value) return cut(el.value, 120);
    if (el.getAttribute('placeholder')) return cut(el.getAttribute('placeholder'), 120);
    if (el.getAttribute('title')) return cut(el.getAttribute('title'), 120);
    var icon = el.querySelector && el.querySelector('img[alt],[aria-label],[title]');
    if (icon) return cut(icon.getAttribute('alt') || icon.getAttribute('aria-label') || icon.getAttribute('title'), 120);
    // A label written next to the field without being tied to it.
    var before = el.previousElementSibling && clean(ownText(el.previousElementSibling));
    if (before && before.length < 80) return before;
    return cut(el.getAttribute('name') || '', 80);
  };
  var groupOf = (el) => {
    var set = el.closest('fieldset'), legend = set && set.querySelector('legend');
    if (legend) return cut(ownText(legend), 80);
    var group = el.parentElement && el.parentElement.closest('[role=radiogroup],[role=group]');
    return group ? cut(group.getAttribute('aria-label') || '', 80) : '';
  };
  var optionText = (o) => cut(o.label || o.text, 60);
  var selectState = (el, out) => {
    var options = [...el.options];
    out.value = cut([...el.selectedOptions].map(optionText).join(', '), 200);
    out.options = options.slice(0, 40).map((o) => (o.selected ? '* ' : '') + optionText(o) +
      (o.value && clean(o.value) !== clean(o.label || o.text) ? ' [' + cut(o.value, 40) + ']' : '') + (o.disabled ? ' (disabled)' : ''));
    if (options.length > 40) out.options.push('+' + (options.length - 40) + ' more');
  };
  var valueState = (el, out) => {
    var tag = el.tagName.toLowerCase(), type = tag === 'input' ? el.type : '';
    if (tag === 'select') return selectState(el, out);
    if (type === 'checkbox' || type === 'radio') {
      out.checked = el.indeterminate ? 'mixed' : el.checked;
      if (el.value && el.value !== 'on') out.value = cut(el.value, 60);
    } else if (type === 'password') out.value = el.value ? '[' + el.value.length + ' characters, hidden]' : '';
    else if (type === 'file') out.value = [...(el.files || [])].map((f) => f.name).join(', ');
    else if (tag === 'input' || tag === 'textarea') out.value = cut(el.value, 300);
    else if (el.isContentEditable) out.value = cut(el.innerText, 300);
    if (type && !['text','checkbox','radio','submit','button'].includes(type) && roleOf(el) !== type) out.type = type;
  };
  var ariaState = (el, out) => {
    var aria = (name) => el.getAttribute('aria-' + name);
    var flag = (name) => aria(name) == null ? undefined : aria(name) === 'mixed' ? 'mixed' : aria(name) === 'true';
    for (var name of ['checked','selected','pressed','expanded']) if (out[name] === undefined && flag(name) !== undefined) out[name] = flag(name);
    var role = roleOf(el);
    if (role === 'combobox' && el.tagName !== 'SELECT') {
      if (out.value === undefined) out.value = cut(el.value != null ? el.value : ownText(el), 200);
      var list = aria('controls') && byId(el, aria('controls'));
      var items = list ? [...list.querySelectorAll('[role=option]')] : [];
      if (items.length) out.options = items.slice(0, 40).map((o) => (o.getAttribute('aria-selected') === 'true' ? '* ' : '') + cut(ownText(o), 60));
    }
    if (role === 'slider' || role === 'spinbutton' || /^(date|datetime-local|time|month|week)$/.test(el.type || '')) {
      if (out.value === undefined) out.value = aria('valuetext') || aria('valuenow') || '';
      var min = el.min || aria('valuemin'), max = el.max || aria('valuemax');
      if (min) out.min = min;
      if (max) out.max = max;
      if (el.step) out.step = el.step;
    }
    if (el.required || aria('required') === 'true') out.required = true;
    if (el.disabled || aria('disabled') === 'true' || el.closest('[inert]')) out.disabled = true;
    if (el.readOnly || aria('readonly') === 'true') out.readonly = true;
    if (aria('invalid') === 'true') out.invalid = true;
    else if (el.validity && !el.validity.valid && el.validationMessage && (el.value || el.checked)) out.invalid = cut(el.validationMessage, 120);
  };
  var describe = (el) => {
    var out = {role: roleOf(el), label: labelOf(el)};
    if (el.getAttribute('name')) out.name = el.getAttribute('name');
    valueState(el, out);
    ariaState(el, out);
    var placeholder = el.getAttribute('placeholder');
    if (placeholder && out.label !== cut(placeholder, 120)) out.placeholder = cut(placeholder, 80);
    var group = groupOf(el);
    if (group && group !== out.label) out.group = group;
    if (out.role === 'link' && el.href) out.href = String(el.href).slice(0, 200);
    if (!visible(el)) out.hidden = true;
    return out;
  };
  var isField = (role) => FIELDS.includes(role);
  var list = () => {
    var wanted = clean(arg.query).toLowerCase(), rows = [];
    for (var el of deep(SELECTOR)) {
      var role = roleOf(el);
      if (!role || !(isField(role) || (arg.actions && ACTIONS.includes(role)))) continue;
      if (!visible(el) && !arg.hidden) continue;
      var row = describe(el);
      var haystack = [row.label, row.name, row.placeholder, row.group, row.value].join(' ').toLowerCase();
      if (wanted && !haystack.includes(wanted)) continue;
      rows.push(row);
      if (rows.length >= (arg.limit || 150)) break;
    }
    return rows;
  };
  var matches = (have, want, exact) => {
    have = clean(have).toLowerCase(); want = clean(want).toLowerCase();
    return exact ? have === want : have.includes(want);
  };
  // Exact text wins over a partial match ("Add" over "Add to list") unless {exact} says which.
  var narrow = (els, get, want, exact) => {
    var same = els.filter((el) => matches(get(el), want, true));
    return same.length || exact ? same : els.filter((el) => matches(get(el), want, false));
  };
  var deepest = (els) => els.filter((el) => !els.some((other) => other !== el && el.contains(other)));
  var candidates = (t) => {
    if (t.css) return deep(t.css);
    if (t.text != null) {
      var want = clean(t.text).toLowerCase();
      var texty = deep('*').filter((el) => !['HTML','HEAD','BODY','SCRIPT','STYLE','NOSCRIPT','TEMPLATE'].includes(el.tagName) &&
        clean(el.textContent).toLowerCase().includes(want) && shown(el));
      return deepest(narrow(texty, ownText, t.text, t.exact));
    }
    var els = deep(SELECTOR).filter((el) => roleOf(el));
    if (t.role) els = els.filter((el) => roleOf(el) === t.role);
    var label = t.label != null ? t.label : t.name;
    // A name wins over a label (page.fillForm keys name fields first): normalized the same way
    // __resolveFormField normalizes, so user_email, user-email and "User Email" agree here too.
    var nameNorm = (s) => clean(s).toLowerCase().replace(/[_-]+/g, ' ').replace(/\\s+/g, ' ');
    var byName = t.name != null && nameNorm(t.name) ? els.filter((el) => nameNorm(el.getAttribute('name')) === nameNorm(t.name)) : [];
    if (byName.length) els = byName;
    else if (label != null) els = narrow(els, labelOf, label, t.exact);
    if (t.placeholder != null) els = narrow(els, (el) => el.getAttribute('placeholder') || '', t.placeholder, t.exact);
    // A radio group under one name: {value} narrows the name hits to the one option to check.
    if (t.value != null) els = els.filter((el) => String(el.value == null ? '' : el.value) === String(t.value));
    return els;
  };
  var tagged = (attr) => deep('[' + attr + '="' + arg.token + '"]')[0];
  var findOne = (t, attr, token, clear) => {
    // A find clears only the previous step's tag; the batch's data-v-a41c7e21 tags stay for later fields.
    if (clear) for (var old of deep('[data-v-a41c7e20]')) old.removeAttribute('data-v-a41c7e20');
    var els = candidates(t), seen = els.filter(visible);
    if (seen.length) els = seen;
    if (t.nth != null) els = els.slice(t.nth, t.nth === -1 ? undefined : t.nth + 1);
    if (els.length !== 1) return {count: els.length, matches: els.slice(0, 6).map((el) => roleOf(el) + ' ' + JSON.stringify(labelOf(el) || cut(ownText(el), 60)))};
    var el = els[0];
    // A hidden styled checkbox is clicked through its label; its state is still read from it.
    var act = !shown(el) && el.labels && [...el.labels].find(shown) || el;
    act.setAttribute(attr, token);
    el.setAttribute('data-v-a41c7e22', token);
    // Tag the control itself too (state reads use this, never the label clicked for it); only
    // fillForm's scan sets it, so a later find cannot overwrite it.
    if (attr !== 'data-v-a41c7e20') el.setAttribute('data-v-a41c7e24', token);
    return {count: 1, control: {...describe(el), tag: el.tagName.toLowerCase(), text: cut(ownText(el), 2000)}, controlSelector: '[data-v-a41c7e24="' + token + '"]'};
  };
  var find = () => findOne(arg.find, 'data-v-a41c7e20', arg.token, true);
  // aria-controls wins, even before the popup exists. A missing id stays empty so a stray
  // role=option elsewhere on the page is not a candidate. No owner: the listbox, or the document.
  var optionRoot = (el) => {
    var controls = el.getAttribute('aria-controls');
    if (controls) return byId(el, controls.split(' ')[0]);
    var owns = el.getAttribute('aria-owns');
    if (owns) return byId(el, owns.split(' ')[0]);
    if (roleOf(el) === 'listbox' || (el.querySelector && el.querySelector('[role=option]'))) return el;
    return document;
  };
  var visibleOptions = (root) => root ? [...root.querySelectorAll('[role=option]')].filter(shown) : [];
  var popup = () => {
    var el = tagged('data-v-a41c7e22');
    if (!el) throw new Error('STALE_REF: the control is gone');
    if (el.getAttribute('aria-disabled') === 'true') return {disabled: true};
    var root = optionRoot(el);
    var editable = (/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.readOnly) || el.isContentEditable;
    return {open: roleOf(el) === 'listbox' || visibleOptions(root).length > 0, editable, value: editable ? (el.value != null ? el.value : ownText(el)) : undefined};
  };
  if (arg.mode === 'find') return find();
  if (arg.mode === 'control') { var controlEl = deep(arg.css)[0]; return controlEl ? describe(controlEl) : null; }
  // A styled checkbox can ignore a synthetic pointer click while still reacting to its own
  // activation. page.batch falls back to this before it reports the control stuck.
  if (arg.mode === 'activate') {
    var active = arg.css ? deep(arg.css)[0] : tagged('data-v-a41c7e22');
    if (!active) throw new Error('STALE_REF: the control is gone');
    if (typeof active.click === 'function') active.click();
    return {activated: true, checked: active.checked === undefined ? null : active.checked};
  }
  if (arg.mode === 'findMany') {
    for (var stale of deep('[data-v-a41c7e21],[data-v-a41c7e24]')) { stale.removeAttribute('data-v-a41c7e21'); stale.removeAttribute('data-v-a41c7e24'); }
    return arg.finds.map((spec, index) => {
      var token = arg.token + '-' + index;
      var result = findOne(spec, 'data-v-a41c7e21', token, index === 0);
      return {...result, token, selector: '[data-v-a41c7e21="' + token + '"]'};
    });
  }
  if (arg.mode === 'popup') return popup();
  if (arg.mode === 'cleanup') { for (var elCleanup of deep('[data-v-a41c7e20],[data-v-a41c7e22],[data-v-a41c7e21],[data-v-a41c7e23],[data-v-a41c7e24]')) { elCleanup.removeAttribute('data-v-a41c7e20'); elCleanup.removeAttribute('data-v-a41c7e22'); elCleanup.removeAttribute('data-v-a41c7e21'); elCleanup.removeAttribute('data-v-a41c7e23'); elCleanup.removeAttribute('data-v-a41c7e24'); } return true; }
  return list();
}
// Picking an option in a native select or a custom combobox/listbox (a write): the strict option
// matcher runs in the page, and a loose or ambiguous match returns option_unclear with candidates.
function __pageOptionPick(arg) {
${optionPickSource()}
  var clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  var cut = (s, n) => { s = clean(s); return s.length > n ? s.slice(0, n - 1) + '\\u2026' : s; };
  var deep = (selector) => {
    var roots = [document], out = [];
    while (roots.length) {
      var root = roots.shift();
      out.push(...[...root.querySelectorAll(selector)].filter((el) => !el.closest || !el.closest('[data-v-7f3a2c1e]')));
      for (var el of root.querySelectorAll('*')) if (el.shadowRoot && (!el.closest || !el.closest('[data-v-7f3a2c1e]'))) roots.push(el.shadowRoot);
    }
    return out;
  };
  var byId = (el, id) => { var root = el.getRootNode(); return (root.getElementById && root.getElementById(id)) || document.getElementById(id); };
  var shown = (node) => { var r = node.getBoundingClientRect(); if (!r.width || !r.height) return false; var st = getComputedStyle(node); return st.visibility !== 'hidden' && st.display !== 'none'; };
  var el = deep('[data-v-a41c7e22="' + arg.token + '"]')[0];
  if (!el) throw Error('STALE_REF: the control is gone');
  var optionText = (o) => cut(o.label || o.text || '', 60);
  var optionValue = (o) => o.getAttribute('data-value') || o.getAttribute('value') || '';
  var optionName = (o) => {
    var ids = o.getAttribute('aria-labelledby');
    if (ids) { var named = clean(ids.split(' ').map((id) => { var n = byId(o, id); return n ? (n.innerText || n.textContent || '') : ''; }).join(' ')); if (named) return cut(named, 120); }
    return cut(o.getAttribute('aria-label') || o.innerText || o.textContent || '', 120);
  };
  if (arg.mode === 'select') {
    if (el.tagName !== 'SELECT') return {custom: true};
    var options = [...el.options], picked = [];
    var entries = options.map((o) => ({option: o, label: o.label || o.text || '', value: o.value}));
    for (var want of [].concat(arg.values)) {
      var choice = pickOption(entries, want, {mode: 'write'});
      if (choice.status === 'option_unclear')
        return {unclear: true, code: 'option_unclear', wanted: String(want), options: choice.options.map((entry) => optionText(entry.option))};
      if (choice.status !== 'ok' || !choice.option) throw Error('NO_OPTION: ' + JSON.stringify(want) + ' is not one of ' + options.slice(0, 20).map(optionText).join(' | '));
      picked.push(choice.option.option);
    }
    if (!el.multiple) el.value = picked[0].value;
    else for (var o of options) o.selected = picked.includes(o);
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    return {selected: picked.map(optionText)};
  }
  var controls = el.getAttribute('aria-controls'), owns = el.getAttribute('aria-owns');
  var root = controls ? byId(el, controls.split(' ')[0]) : owns ? byId(el, owns.split(' ')[0]) : ((el.getAttribute('role') || '').split(' ')[0] === 'listbox' || (el.querySelector && el.querySelector('[role=option]'))) ? el : document;
  var options = root ? [...root.querySelectorAll('[role=option]')].filter(shown) : [];
  if (!options.length) return {waiting: true};
  var wanted = String(arg.want);
  var entries2 = options.map((o) => ({option: o, label: optionName(o), value: optionValue(o)}));
  var picked2 = pickOption(entries2, wanted, {mode: 'write'});
  var listed = options.slice(0, 20).map((o) => optionName(o) || optionValue(o));
  if (picked2.status === 'option_unclear')
    return {waiting: false, unclear: true, code: 'option_unclear', wanted: wanted, options: picked2.options.map((entry) => optionName(entry.option) || optionValue(entry.option))};
  if (picked2.status !== 'ok' || !picked2.option) return {waiting: false, options: listed};
  var hit = picked2.option.option;
  var multi = (root && root.getAttribute && root.getAttribute('aria-multiselectable') === 'true') || el.getAttribute('aria-multiselectable') === 'true';
  var name = optionName(hit) || optionValue(hit);
  if (multi && hit.getAttribute('aria-selected') === 'true') return {already: true, name};
  hit.setAttribute('data-v-a41c7e23', arg.tag);
  return {name, selector: '[data-v-a41c7e23="' + arg.tag + '"]'};
}
// Frames worth reading: real pages, not ad or tracking frames, at most eight.
var __QUIET_FRAMES = /doubleclick|googlesyndication|googletagmanager|adservice|amazon-adsystem|criteo|facebook\\.com\\/tr|about:blank/i;
async function __otherFrames(target, pattern) {
  var frames = await browser.page(target).frames().catch(() => []);
  return frames.slice(1).filter((f) => /^https?:/.test(f.url) && !__QUIET_FRAMES.test(f.url) && (!pattern || pattern.test(f.url))).slice(0, 8);
}
async function __controlsList(target, options = {}) {
  if (typeof options === 'string') options = {query: options};
  var arg = {mode: 'list', query: options.query || '', actions: !!options.actions, hidden: !!options.hidden, limit: __clamp(options.limit ?? 150, 1, 400)};
  var rows = await browser.page(target).inspect(__pageControls, arg);
  if (options.frames === false) return rows;
  for (var frame of await __otherFrames(target)) {
    var inFrame = await frame.evaluate(__pageControls, arg).catch(() => []);
    for (var row of inFrame || []) rows.push({...row, frame: String(frame.url).slice(0, 120)});
  }
  return rows;
}

var __tagSeq = 0;
var __BATCH_ACTIONS = ['click','fill','type','select','check','uncheck','press','read','readUrl','wait','chip'];
var __BATCH_WRITES = ['click','fill','type','select','check','uncheck','press','chip'];
var __TARGET_KEYS = ['label','role','name','text','placeholder','css'];
// Every step is checked before the first one runs, so a typo in step 6 cannot leave half a form.
function __batchStep(op, index) {
  var where = 'page.batch step ' + (index + 1);
  if (!op || typeof op !== 'object') throw Error(where + ' is not an object');
  var action = String(op.action || '');
  if (!__BATCH_ACTIONS.includes(action)) throw Error(where + ': action must be one of ' + __BATCH_ACTIONS.join(', '));
  var target = typeof op.target === 'string' ? {css: op.target} : op.target;
  var needsTarget = !['readUrl', 'wait'].includes(action);
  if (needsTarget && (!target || typeof target !== 'object' || !__TARGET_KEYS.some((key) => target[key] != null)))
    throw Error(where + ' (' + action + ') needs a target: {label}, {role, name}, {text}, {placeholder} or {css}, plus {frame: urlPart} inside an iframe and {nth} for one of several');
  if ((action === 'fill' || action === 'type') && typeof op.value !== 'string' && typeof op.value !== 'number' && !(op.field && typeof op.value === 'boolean'))
    throw Error(where + ': fill needs a string value');
  if (action === 'select' && op.value == null) throw Error(where + ': select needs a value (option text or value, or a list)');
  if (action === 'chip' && (target.frame || typeof op.value !== 'string' || !op.value.trim() ||
      typeof op.chipSelector !== 'string' || !op.chipSelector.trim()))
    throw Error(where + ': chip needs a top-level input, a value and a chipSelector');
  if (action === 'press' && !op.value && !op.key) throw Error(where + ': press needs a key');
  if (action === 'readUrl' && op.expect == null) throw Error(where + ': readUrl needs expect (part of the URL)');
  const check = (spec, phase) => {
    if (spec == null) return undefined;
    if (typeof spec !== 'object' || Array.isArray(spec)) throw Error(where + ': ' + phase + ' needs a check object');
    var checkTarget = typeof spec.target === 'string' ? {css: spec.target} : spec.target;
    if (spec.url == null && (!checkTarget || typeof checkTarget !== 'object' || !__TARGET_KEYS.some(key => checkTarget[key] != null)))
      throw Error(where + ': ' + phase + ' needs target or url');
    if (spec.timeout != null && (!Number.isFinite(spec.timeout) || spec.timeout < 100 || spec.timeout > 30000))
      throw Error(where + ': ' + phase + ' timeout must be 100 to 30000');
    return {...spec, target:checkTarget};
  };
  return {...op, id: String(op.id || index + 1), action, target,
    before: check(op.before, 'before'), after: check(op.after, 'after')};
}
function __expected(text, expect) {
  if (expect instanceof RegExp) return expect.test(String(text));
  var norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().toLowerCase();
  return norm(text).includes(norm(expect));
}
// Finds the one element a step names, waiting for it to appear (a wizard's next page, a result).
async function __batchFind(target, op, wait = true) {
  var frame = op.target.frame ? await __batchFrame(target, op.target.frame) : null;
  var token = 'b' + (++__tagSeq), deadline = Date.now() + Math.min(30000, op.timeout ?? 8000), found;
  var arg = {mode: 'find', token, find: op.target};
  do {
    found = frame ? await frame.evaluate(__pageControls, arg) : await browser.page(target).inspect(__pageControls, arg);
    if (found.count === 1 || found.count > 1 || !wait) break;
    await __sleep(200);
  } while (Date.now() < deadline);
  if (found.count !== 1)
    throw Error((found.count ? 'AMBIGUOUS: ' + found.count + ' elements match ' : 'TARGET_NOT_FOUND: nothing matches ') + JSON.stringify(op.target) +
      (found.matches && found.matches.length ? ' (' + found.matches.join('; ') + '); add {exact: true}, {nth} or a role' : ''));
  return {frame, token, selector: '[data-v-a41c7e20="' + token + '"]', control: found.control};
}
async function __batchFrame(target, part) {
  // An exact frameKey/frameId, index, {name, url, index} or 'srcdoc' names one frame outright.
  var all = await browser.page(target).frames().catch(() => []);
  if (typeof part !== 'string' || /^(about:)?srcdoc$/i.test(part) || all.some((f) => f.frameKey === part || f.frameId === part)) {
    var hit = __matchFrame(all, part);
    if (!hit) throw Error('FRAME: no frame matches ' + JSON.stringify(part) + '; await page.frames() lists them');
    return hit;
  }
  var frames = (await __otherFrames(target)).filter((f) => String(f.url).includes(String(part)));
  if (frames.length !== 1) throw Error('FRAME: ' + frames.length + ' frames have ' + JSON.stringify(part) + ' in their URL; await page.frames() lists them');
  return frames[0];
}
async function __batchAct(target, found, kind, value, options = {}) {
  if (found.frame) return kind === 'fill' ? found.frame.fill(found.selector, String(value)) : found.frame.click(found.selector);
  var locator = browser.page(target).locator(found.selector);
  // {human: true} on a fillForm step reuses the engine's human-paced typing; clicks are unchanged.
  return kind === 'fill' ? locator.fill(String(value), options.human ? {pace: 'human'} : {}) : locator.click();
}
async function __batchRead(target, op) {
  var deadline = Date.now() + Math.min(30000, op.timeout ?? 10000), last;
  do {
    try {
      last = (await __batchFind(target, op, false)).control;
      if (op.expect == null || __expected(last.text + ' ' + (last.value ?? ''), op.expect)) return {read: last.value ?? last.text, effect: 'confirmed', label: 'Read'};
    } catch (error) { if (!/TARGET_NOT_FOUND/.test(String(error.message))) throw error; }
    await __sleep(250);
  } while (Date.now() < deadline);
  throw Error('EXPECTATION_FAILED: ' + JSON.stringify(op.target) + (last ? ' shows ' + JSON.stringify(String(last.value ?? last.text).slice(0, 200)) : ' never appeared') + ', not ' + JSON.stringify(String(op.expect)));
}
async function __batchUrl(target, op) {
  var deadline = Date.now() + Math.min(30000, op.timeout ?? 10000), url;
  do {
    url = await browser.page(target).inspect(() => location.href);
    if (__expected(url, op.expect)) return {url, effect: 'confirmed', label: 'Read'};
    await __sleep(250);
  } while (Date.now() < deadline);
  throw Error('EXPECTATION_FAILED: the URL is ' + url + ', without ' + JSON.stringify(String(op.expect)));
}
function __optionWant(item) {
  if (item && typeof item === 'object') return String(item.label != null ? item.label : item.value ?? '');
  return item;
}
// Polls the open list. A miss names the options that were actually visible.
function __unclearOption(unclear) {
  return Error('OPTION_UNCLEAR: option_unclear: ' + JSON.stringify(String(unclear.wanted)) + ' has candidates (' +
    (unclear.options || []).join(' | ') + '); refusing to guess on a write. Pass the exact option label or value.');
}
async function __pickOption(scope, token, value, waitMs = 4000) {
  var deadline = Date.now() + waitMs, last;
  do {
    last = await scope(__pageOptionPick, {mode: 'pick', token, want: String(value), tag: 'o' + (++__tagSeq)});
    if (!last.waiting) break;
    await __sleep(100);
  } while (Date.now() < deadline);
  if (!last || last.waiting) throw Error('NO_OPTION: ' + JSON.stringify(String(value)) + ' is not one of (no options appeared)');
  if (last.unclear) throw __unclearOption(last);
  if (!last.selector && !last.already) throw Error('NO_OPTION: ' + JSON.stringify(String(value)) + ' is not one of ' + (last.options || []).join(' | '));
  return last;
}
async function __batchSelect(target, op, found) {
  var scope = found.frame ? (fn, arg) => found.frame.evaluate(fn, arg) : (fn, arg) => browser.page(target).inspect(fn, arg);
  var values = [].concat(op.value).map(__optionWant);
  var result = await scope(__pageOptionPick, {mode: 'select', token: found.token, values});
  if (result.unclear) throw __unclearOption(result);
  if (!result.custom) {
    // Set in the page directly, so mark the tab changed for the log; a value-only change does
    // not need the cell's final observation.
    __markValueOnly(target);
    return result;
  }
  // A custom widget: refuse aria-disabled, open it unless it is already a list, then click the
  // option that lives inside aria-controls.
  var popup = await scope(__pageControls, {mode: 'popup', token: found.token});
  if (popup.disabled) throw Error('TARGET_DISABLED: the control is aria-disabled');
  if (popup.editable && values.length === 1) return __typeAndPick(target, scope, found, values[0]);
  if (!popup.open) await __batchAct(target, found, 'click');
  var picked = [];
  for (var value of values) {
    var hit = await __pickOption(scope, found.token, value);
    if (!hit.already) await __batchAct(target, {...found, selector: hit.selector}, 'click');
    picked.push(hit.name);
  }
  return {selected: picked};
}
// An autocomplete (a combobox you type in, its options arriving after a request): type the value,
// wait up to 3 s for a visible option that matches, click it, then read the field back.
async function __typeAndPick(target, scope, found, value) {
  await __batchAct(target, found, 'fill', value);
  var hit = await __pickOption(scope, found.token, value, 3000);
  if (!hit.already) await __batchAct(target, {...found, selector: hit.selector}, 'click');
  var after = await scope(__pageControls, {mode: 'popup', token: found.token}).catch(() => ({}));
  var norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  // The input already contained the search text before the click. It is not proof
  // that the widget committed the option. Refuse to claim a selection without readback.
  var verified = after.value !== undefined && norm(after.value) !== norm(value) && norm(after.value) === norm(hit.name);
  return {selected: verified ? [hit.name] : [], attempted: hit.name, value: after.value, verified,
    effect: verified ? 'confirmed' : 'unverifiable'};
}
// selectOption tags the locator's element, then uses the same select path as page.batch.
async function __locatorSelect(target, element, index, value) {
  var token = 's' + (++__tagSeq);
  await __locatorRead(target, element, index, function (found, token) {
    var el = found[0];
    if (!el) throw new Error('TARGET_NOT_FOUND: no element matches');
    el.setAttribute('data-v-a41c7e20', token);
    el.setAttribute('data-v-a41c7e22', token);
  }, token);
  try {
    return await __batchSelect(target, {value: value, target: {}}, {token: token, selector: '[data-v-a41c7e20="' + token + '"]'});
  } finally {
    await browser.page(target).inspect(__pageControls, {mode: 'cleanup'}).catch(function () {});
  }
}
// The control's own state after an action: its scanned tag, else a fresh find.
async function __batchControl(target, op, found) {
  var selector = (op.ready && op.ready.controlSelector) || (found && found.controlSelector);
  if (selector) {
    var hit = await browser.page(target).inspect(__pageControls, {mode: 'control', css: selector}).catch(function () { return null; });
    if (hit) return hit;
  }
  return (await __batchFind(target, op)).control;
}
async function __batchCheck(target, op, found) {
  var want = op.action === 'check';
  if (found.control.checked === want) return {checked: want, unchanged: true};
  await __batchAct(target, found, 'click');
  var after;
  for (var tries = 0; tries < 5; tries++) {
    after = await __batchControl(target, op, found);
    if (after && after.checked === want) break;
    await __sleep(200);
  }
  // A styled or covered checkbox can swallow the click; its own DOM activation is the real behavior.
  if ((!after || after.checked !== want) && ['checkbox', 'radio', 'switch'].includes(found.control.role)) {
    var controlSelector = (op.ready && op.ready.controlSelector) || found.controlSelector;
    await browser.page(target).inspect(__pageControls, {...(controlSelector ? {css: controlSelector} : {token: found.token}), mode: 'activate'}).catch(function () {});
    for (var retry = 0; retry < 5; retry++) {
      after = await __batchControl(target, op, found);
      if (after && after.checked === want) break;
      await __sleep(200);
    }
  }
  if (!after || after.checked !== want) throw Error('the control is still ' + (after && after.checked ? 'checked' : 'unchecked') + ' after clicking it');
  return {checked: want};
}
async function __batchRun(target, op) {
  if (op.action === 'readUrl') return __batchUrl(target, op);
  if (op.action === 'read') return __batchRead(target, op);
  if (op.action === 'wait' && !op.target) { await __sleep(Math.min(10000, op.ms ?? 500)); return {effect: 'confirmed', label: 'Wait'}; }
  if (op.field) return op.ready ? __batchReady(target, op) : __batchField(target, op);
  var found = await __batchFind(target, op);
  if (op.action === 'wait') return {found: found.control.label || found.control.text};
  if (op.action === 'select') return __batchSelect(target, op, found);
  if (op.action === 'chip') {
    var page = browser.page(target), spec = {kind:'text', selector:op.chipSelector, contains:op.value, exact:true};
    if (await page.peek(__checkedPageFact, spec)) return {effect:'confirmed', unchanged:true};
    var field = page.locator(found.selector);
    var filled = await field.fill(op.value);
    if (filled.effect !== 'confirmed') throw Error('INPUT_NOT_APPLIED: chip text was not verified; Enter was not sent');
    await field.press('Enter');
    var deadline = Date.now() + Math.min(30000, op.timeout ?? 2500);
    do {
      if (await page.peek(__checkedPageFact, spec)) return {effect:'confirmed', committed:true};
      await __sleep(80);
    } while (Date.now() < deadline);
    throw Error('EXPECTATION_FAILED: the chip was not observed after Enter; inspect before retrying');
  }
  if (op.action === 'check' || op.action === 'uncheck') return __batchCheck(target, op, found);
  if (op.action === 'press') {
    if (found.frame) { await found.frame.click(found.selector); await browser.page(target).keyboard(String(op.key || op.value)); }
    else await browser.page(target).locator(found.selector).press(String(op.key || op.value));
    return {pressed: String(op.key || op.value)};
  }
  if (op.action === 'click') return __batchDone(await __batchAct(target, found, 'click'), 'click', found);
  return __batchDone(await __batchAct(target, found, 'fill', op.value), 'fill', found);
}
// page.fillForm is implemented in code-api-form.ts (__fillFormTyped there): typed extraction,
// name-first matching with a pre-fill ambiguity refusal, per-field scrolling, human-paced typing,
// and the submit ladder. This name stays so every caller (page.fillForm, site.fillForm) is unchanged.
async function __fillForm(target, values, options = {}) {
  return __fillFormTyped(target, values, options);
}
// __fieldStep, __batchReady and __batchField live with __fillFormTyped in code-api-form.ts.
// Waits until the page's text shows the given words (case and spacing ignored).
async function __waitText(target, text, timeout) {
  var deadline = Date.now() + Math.min(30000, timeout), seen = '';
  do {
    seen = await browser.page(target).inspect(() => document.body ? document.body.innerText : '');
    if (__expected(seen, text)) return {seen: text};
    await __sleep(250);
  } while (Date.now() < deadline);
  throw Error('EXPECTATION_FAILED: the page never showed ' + JSON.stringify(text) + '; it shows ' + JSON.stringify(String(seen).replace(/\\s+/g, ' ').slice(0, 300)));
}
function __batchDone(result, kind, found) {
  var name = found.control.label || found.control.text || found.control.placeholder || found.control.name || '';
  var verb = kind === 'fill' ? 'Fill' : 'Click';
  return {
    ...(kind === 'fill' ? {filled: name} : {clicked: name}),
    effect: result && result.effect || 'unverifiable',
    label: result && result.label || (name ? verb + ' “' + name + '”' : verb),
  };
}
function __worstEffect(effects) {
  var rank = {refused: 0, suspected_noop: 1, unverifiable: 2, confirmed: 3, opened_tab: 3};
  var best = 'confirmed', score = 3, seen = false;
  for (var effect of effects) {
    var key = rank[effect] === undefined ? 'unverifiable' : effect;
    seen = true;
    if (rank[key] < score) { best = key; score = rank[key]; }
  }
  return seen ? best : 'unverifiable';
}
async function __batchCheckSpec(target, spec) {
  if (spec.url != null) return __batchUrl(target, {expect: spec.url, timeout: spec.timeout});
  return __batchRead(target, {target:spec.target, expect:spec.text, timeout:spec.timeout});
}
async function __batch(target, ops, options = {}) {
  if (!Array.isArray(ops) || !ops.length) throw Error('page.batch takes a list of steps: [{action, target, value}]');
  if (ops.length > 40) throw Error('page.batch takes at most 40 steps; split it');
  ops = ops.map(__batchStep);
  var last = ops[ops.length - 1], changes = ops.some((op) => __BATCH_WRITES.includes(op.action));
  if (changes && !options.observe && !options.__checked && !(last.after && (last.after.url != null || last.after.text != null)) && !(['read', 'readUrl'].includes(last.action) && last.expect != null))
    throw Error('A page.batch that changes the page ends with a check of the result: {action: "read", target, expect: "text you should now see"} or {action: "readUrl", expect: "/done"}; or pass {observe: true} to get what changed instead');
  var started = Date.now(), steps = [];
  try {
    for (var op of ops) {
      var at = Date.now();
      var phase = 'before', attempted = false;
      try {
        if (op.before) await __batchCheckSpec(target, op.before);
        phase = 'action';
        var done = await __batchRun(target, op);
        attempted = true;
        phase = 'after';
        if (op.after) await __batchCheckSpec(target, op.after);
        steps.push({id: op.id, action: op.action, ...done, ms: Date.now() - at});
      } catch (error) {
        var message = String(error && error.message || error), code = /^([A-Z_]+): /.exec(message);
        var issue = Error((code ? code[0] : '') + 'page.batch step ' + op.id + ' (' + op.action + ') failed: ' + (code ? message.slice(code[0].length) : message) +
          '. Phase: ' + phase + '. Done before it: ' + (steps.map((step) => step.id).join(', ') || 'nothing') + ' (those changes stay). Look at the page before retrying.');
        issue.batch = {failedStep:op.id, phase, actionReturned:attempted, completed:steps.map(step => step.id)};
        throw issue;
      }
      if (options.pace) await __sleep(Math.min(1000, options.pace));
    }
  } finally {
    await browser.page(target).inspect(__pageControls, {mode: 'cleanup'}).catch(() => {});
  }
  for (var step of steps) if (!step.effect) step.effect = 'unverifiable';
  var result = {ok: true, effect: __worstEffect(steps.map((step) => step.effect)), ms: Date.now() - started, steps};
  if (options.observe) result.changed = await bu.state({target, final: true, delta: true});
  return result;
}

// Page-side: a cookie notice or a promotion covering the page, and the button that closes it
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
}

`;
