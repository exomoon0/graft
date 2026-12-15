// Record a human demonstration on the current page and turn it into browser_code that can be
// saved as a site skill. The page-side listeners write steps to a global array; the sandbox
// drains that array on a short loop so steps survive full navigations. Passwords are redacted
// before they leave the page. Typed values become explicit declared inputs (never literals in
// the generated code): the emitted function takes one inputs object, validates it (unknown,
// missing and wrong-typed inputs fail before anything runs) and replays the steps with those
// values, so the same recorded flow answers a different question per call. Evaluated in the
// sandbox realm.
export const browserDemonstrationApi = `
function __demoInstall(options) {
  try {
    if (window.__uxDemoCleanup) window.__uxDemoCleanup();
    var state = { id: options.id, steps: [] };
    window.__uxDemo = state;
    function cssPath(element) {
      var id = element.getAttribute('id');
      if (id) return '#' + CSS.escape(id);
      var attributes = ['data-testid', 'data-test', 'name', 'aria-label'];
      for (var i = 0; i < attributes.length; i++) {
        var value = element.getAttribute(attributes[i]);
        if (!value) continue;
        var candidate = '[' + attributes[i] + '="' + CSS.escape(value) + '"]';
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      var parent = element.parentElement;
      var tag = element.tagName.toLowerCase();
      if (!parent) return tag;
      var siblings = Array.prototype.filter.call(parent.children, function (child) { return child.tagName === element.tagName; });
      return cssPath(parent) + ' > ' + tag + ':nth-of-type(' + (siblings.indexOf(element) + 1) + ')';
    }
    function nameFor(element) {
      var label = element.getAttribute('aria-label');
      if (label && label.trim()) return label.trim();
      var labelledBy = element.getAttribute('aria-labelledby');
      if (labelledBy) {
        var text = labelledBy.split(/\\s+/).map(function (id) { var node = document.getElementById(id); return node ? node.textContent || '' : ''; }).join(' ').replace(/\\s+/g, ' ').trim();
        if (text) return text;
      }
      var value = (element.textContent || '').replace(/\\s+/g, ' ').trim();
      return value ? value.slice(0, 120) : undefined;
    }
    function roleFor(element) {
      var explicit = element.getAttribute('role');
      if (explicit) return explicit;
      if (element instanceof HTMLButtonElement) return 'button';
      if (element instanceof HTMLAnchorElement) return 'link';
      if (element instanceof HTMLInputElement) {
        if (element.type === 'checkbox') return 'checkbox';
        if (element.type === 'radio') return 'radio';
        return 'textbox';
      }
      if (element instanceof HTMLSelectElement) return 'combobox';
      if (element instanceof HTMLTextAreaElement || (element instanceof HTMLElement && element.isContentEditable)) return 'textbox';
      return undefined;
    }
    function fieldFor(element) {
      var field = {};
      try {
        var name = element.getAttribute && element.getAttribute('name');
        if (name) field.name = name;
        var id = element.getAttribute && element.getAttribute('id');
        if (id) field.id = id;
        var label = element.getAttribute && element.getAttribute('aria-label');
        if (!label && element.labels && element.labels.length) label = element.labels[0].textContent;
        if (!label && element.id && typeof document.querySelector === 'function' && typeof CSS !== 'undefined' && CSS.escape) {
          var lab = document.querySelector('label[for="' + CSS.escape(element.id) + '"]');
          if (lab) label = lab.textContent;
        }
        if (label) {
          label = String(label).replace(/\s+/g, ' ').trim().slice(0, 80);
          if (label) field.label = label;
        }
        var placeholder = element.getAttribute && element.getAttribute('placeholder');
        if (placeholder) field.placeholder = placeholder;
        if (typeof element.type === 'string' && element.type) field.inputType = element.type;
        field.tag = element.tagName ? element.tagName.toLowerCase() : '';
        if (element instanceof HTMLSelectElement) {
          field.options = [];
          for (var i = 0; i < element.options.length; i++) field.options.push({ value: element.options[i].value, label: element.options[i].textContent || '' });
        }
      } catch (error) {}
      return field;
    }
    function send(step) {
      if (state.steps.length >= 500) state.steps.splice(0, state.steps.length - 500);
      state.steps.push(step);
    }
    function onClick(event) {
      var target = (event.composedPath ? event.composedPath() : [event.target]).filter(function (item) { return item instanceof Element; })[0];
      var actionable = target && target.closest("button, a[href], summary, [role='button'], [role='link'], [role='tab'], [role='menuitem']");
      if (!actionable) return;
      var role = roleFor(actionable);
      var name = nameFor(actionable);
      send({ kind: 'click', selector: cssPath(actionable), role: role, name: name });
    }
    function onInput(event) {
      var element = event.target;
      if (element instanceof HTMLInputElement) {
        if (['checkbox', 'radio', 'file', 'button', 'submit', 'reset'].indexOf(element.type) >= 0) return;
        var field = fieldFor(element);
        var secretText = (field.name || '') + ' ' + (field.id || '') + ' ' + (field.label || '');
        var redacted = element.type === 'password' || /password|passcode/i.test(secretText);
        send({ kind: 'fill', selector: cssPath(element), value: redacted ? '' : element.value, redacted: redacted, field: field });
      } else if (element instanceof HTMLTextAreaElement) {
        send({ kind: 'fill', selector: cssPath(element), value: element.value, field: fieldFor(element) });
      } else if (element instanceof HTMLElement && element.isContentEditable) {
        send({ kind: 'fill', selector: cssPath(element), value: element.innerText, field: fieldFor(element) });
      }
    }
    function onChange(event) {
      var element = event.target;
      if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) {
        send({ kind: 'check', selector: cssPath(element), checked: element.checked, field: fieldFor(element) });
      } else if (element instanceof HTMLSelectElement) {
        send({ kind: 'select', selector: cssPath(element), value: element.value, field: fieldFor(element) });
      } else {
        onInput(event);
      }
    }
    var lastUrl = location.href;
    function onNavigate() {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      send({ kind: 'navigation', url: lastUrl });
    }
    document.addEventListener('click', onClick, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onChange, true);
    window.addEventListener('popstate', onNavigate);
    window.addEventListener('hashchange', onNavigate);
    window.__uxDemoCleanup = function () {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onChange, true);
      window.removeEventListener('popstate', onNavigate);
      window.removeEventListener('hashchange', onNavigate);
      if (window.__uxDemo === state) delete window.__uxDemo;
      delete window.__uxDemoCleanup;
    };
  } catch (error) {}
}
function __demoDrain() {
  var state = window.__uxDemo;
  return state ? state.steps.splice(0, state.steps.length) : null;
}
function __demoUninstall(options) {
  if (window.__uxDemo && window.__uxDemo.id === options.id && window.__uxDemoCleanup) window.__uxDemoCleanup();
}
function __demoCamel(text) {
  var words = String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\\s+/).filter(Boolean);
  var name = words.map(function (word, index) { return index ? word.charAt(0).toUpperCase() + word.slice(1) : word; }).join('').slice(0, 32);
  if (name && /^[0-9]/.test(name)) name = 'value' + name;
  return name;
}
function __demoBaseName(step) {
  var field = step.field || {};
  var candidates = [field.name, field.id, field.label, field.placeholder];
  for (var i = 0; i < candidates.length; i++) {
    var named = __demoCamel(candidates[i]);
    if (named) return named;
  }
  var match = String(step.selector || '').match(/#([A-Za-z0-9_-]+)/) || String(step.selector || '').match(/\\[(?:name|data-testid|data-test|aria-label)="([^"]+)"/);
  if (match) {
    var fromSelector = __demoCamel(match[1]);
    if (fromSelector) return fromSelector;
  }
  return step.kind === 'check' ? 'checked' : step.kind === 'select' ? 'selected' : 'value';
}
function __demoRedacted(step) {
  if (step.redacted) return true;
  var field = step.field || {};
  if (field.inputType === 'password') return true;
  return /password|passcode/i.test((field.name || '') + ' ' + (field.id || '') + ' ' + (field.label || ''));
}
function __demoInputs(steps) {
  var bySelector = {};
  var list = [];
  var redacted = [];
  for (var i = 0; i < steps.length; i++) {
    var step = steps[i];
    if (step.kind !== 'fill' && step.kind !== 'select' && step.kind !== 'check') continue;
    if (step.kind === 'fill' && __demoRedacted(step)) {
      if (redacted.indexOf(step.selector) < 0) redacted.push(step.selector);
      continue;
    }
    if (bySelector[step.selector]) continue;
    var base = __demoBaseName(step) || 'value';
    var name = base;
    var suffix = 2;
    while (list.some(function (item) { return item.name === name; })) name = base + suffix++;
    var inputType = step.field && step.field.inputType;
    var type = step.kind === 'check' ? 'boolean' : inputType === 'number' || inputType === 'range' ? 'number' : 'string';
    var example = step.kind === 'check' ? Boolean(step.checked) : step.value;
    if (type === 'number') {
      var parsed = Number(example);
      example = String(example).trim() !== '' && Number.isFinite(parsed) ? parsed : String(example);
    }
    var descriptor = { name: name, type: type, kind: step.kind, selector: step.selector, example: example, required: true };
    if (step.field) descriptor.field = step.field;
    if (step.kind === 'select' && step.field && Array.isArray(step.field.options) && step.field.options.length)
      descriptor.options = step.field.options.map(function (option) { return String(option.value); });
    bySelector[step.selector] = descriptor;
    list.push(descriptor);
  }
  return { list: list, redacted: redacted };
}
function __demoDescribe(descriptor) {
  var field = descriptor.field || {};
  var hint = field.label || field.name || field.placeholder || '';
  hint = String(hint).replace(/\\s+/g, ' ').trim();
  return 'Demonstrated ' + descriptor.kind + ' input for ' + descriptor.selector + (hint ? ' (' + hint + ')' : '');
}
function __demoSchema(inputs) {
  var properties = {};
  inputs.forEach(function (descriptor) {
    var spec = { type: descriptor.type, example: descriptor.example, 'x-from': 'demonstration', description: __demoDescribe(descriptor) };
    if (descriptor.options) spec.enum = descriptor.options;
    properties[descriptor.name] = spec;
  });
  return { type: 'object', properties: properties, required: inputs.map(function (descriptor) { return descriptor.name; }), additionalProperties: false };
}
function __demoFormat(steps, startedUrl) {
  var host = '';
  try { host = new URL(startedUrl).hostname; } catch (error) {}
  var base = host ? host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) : 'site';
  var functionName = 'run' + base.split('-').filter(Boolean).map(function (part) { return part.charAt(0).toUpperCase() + part.slice(1); }).join('') + 'Demo';
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(functionName)) functionName = 'runRecordedDemo';
  var inferred = __demoInputs(steps);
  var inputs = inferred.list;
  var names = inputs.map(function (descriptor) { return descriptor.name; });
  var bySelector = {};
  inputs.forEach(function (descriptor) { bySelector[descriptor.selector] = descriptor; });
  var declared = names.length ? names.join(', ') : 'none';
  var lines = ['async function ' + functionName + '(inputs) {', '  inputs = inputs || {};'];
  if (inputs.length)
    lines.push('  // Inputs: ' + inputs.map(function (descriptor) { return descriptor.name + ' (' + descriptor.type + ', ' + String(descriptor.selector).replace(/[\\r\\n]+/g, ' ') + ')'; }).join('; ') + '.');
  lines.push('  var __demoKnown = ' + JSON.stringify(names) + ';');
  lines.push('  for (var __demoKey of Object.keys(inputs)) if (!__demoKnown.includes(__demoKey)) throw new Error(' + JSON.stringify('DEMO_INPUT_UNKNOWN: unknown input "') + ' + __demoKey + ' + JSON.stringify('"; declared inputs: ' + declared) + ');');
  lines.push('  for (var __demoName of __demoKnown) if (!Object.prototype.hasOwnProperty.call(inputs, __demoName) || inputs[__demoName] === undefined) throw new Error(' + JSON.stringify('DEMO_INPUT_MISSING: missing required input "') + ' + __demoName + ' + JSON.stringify('"; declared inputs: ' + declared) + ');');
  inputs.forEach(function (descriptor) {
    if (descriptor.type === 'boolean')
      lines.push('  if (typeof inputs.' + descriptor.name + ' !== "boolean") throw new Error(' + JSON.stringify('DEMO_INPUT_TYPE: input "' + descriptor.name + '" must be a boolean') + ');');
    else if (descriptor.type === 'number')
      lines.push('  if (!((typeof inputs.' + descriptor.name + ' === "number" && Number.isFinite(inputs.' + descriptor.name + ')) || (typeof inputs.' + descriptor.name + ' === "string" && inputs.' + descriptor.name + '.trim() !== "" && Number.isFinite(Number(inputs.' + descriptor.name + '))))) throw new Error(' + JSON.stringify('DEMO_INPUT_TYPE: input "' + descriptor.name + '" must be a number') + ');');
    else
      lines.push('  if (typeof inputs.' + descriptor.name + ' !== "string") throw new Error(' + JSON.stringify('DEMO_INPUT_TYPE: input "' + descriptor.name + '" must be a string') + ');');
    if (descriptor.options && descriptor.options.length)
      lines.push('  if (!' + JSON.stringify(descriptor.options) + '.includes(inputs.' + descriptor.name + ')) throw new Error(' + JSON.stringify('DEMO_INPUT_OPTION: input "' + descriptor.name + '" must be one of: ' + descriptor.options.join(', ')) + ');');
  });
  lines.push('  await page.goto(' + JSON.stringify(startedUrl) + ');');
  for (var i = 0; i < steps.length; i++) {
    var step = steps[i];
    var descriptor = bySelector[step.selector];
    if (step.kind === 'navigation') lines.push('  // Navigated to ' + step.url);
    else if (step.kind === 'click') {
      var note = step.role && step.name ? ' // ' + step.role + ' ' + JSON.stringify(step.name) : '';
      lines.push('  await page.locator(' + JSON.stringify(step.selector) + ').click()' + note);
    } else if (step.kind === 'fill' && __demoRedacted(step)) {
      lines.push('  // Fill ' + JSON.stringify(step.selector) + ' (redacted; not an input, type it at run time if needed).');
    } else if (step.kind === 'fill' && descriptor) {
      var fillValue = descriptor.type === 'number' ? 'String(inputs.' + descriptor.name + ')' : 'inputs.' + descriptor.name;
      lines.push('  await page.locator(' + JSON.stringify(step.selector) + ').fill(' + fillValue + ')');
    } else if (step.kind === 'check' && descriptor) {
      lines.push('  await (inputs.' + descriptor.name + ' ? page.locator(' + JSON.stringify(step.selector) + ').check() : page.locator(' + JSON.stringify(step.selector) + ').uncheck());');
    } else if (step.kind === 'select' && descriptor) {
      lines.push('  await page.locator(' + JSON.stringify(step.selector) + ').selectOption(inputs.' + descriptor.name + ')');
    }
  }
  lines.push('  var __readText = "";');
  lines.push('  try { var __read = await page.read(); __readText = String((__read && __read.text) || "").slice(0, 4000); } catch (error) {}');
  var echoed = inputs.map(function (descriptor) { return descriptor.name + ': inputs.' + descriptor.name; }).join(', ');
  lines.push('  return { url: String(page.url), title: await page.title(), text: __readText, inputs: {' + echoed + '} };');
  lines.push('}');
  return { code: lines.join('\\n'), functionName: functionName, inputs: inputs, redacted: inferred.redacted };
}
function __demoSkill(result) {
  var host = '';
  try { host = new URL(result.startedUrl).hostname; } catch (error) {}
  var base = host ? host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) : 'site';
  var exampleInputs = {};
  (result.inputs || []).forEach(function (descriptor) { exampleInputs[descriptor.name] = descriptor.example; });
  var names = (result.inputs || []).map(function (descriptor) { return descriptor.name; });
  return {
    name: ('demo-' + base + '-' + Date.now().toString(36)).slice(0, 64),
    domains: host ? [host] : [],
    description: 'Recorded demonstration on ' + (host || result.startedUrl) + (names.length ? '. Parameterized inputs: ' + names.join(', ') : ''),
    examples: 'await ' + result.functionName + '(' + JSON.stringify(exampleInputs) + ')',
    code: result.code,
    inputs: result.inputSchema,
    demonstration: {
      inputs: exampleInputs,
      typed: (result.inputs || []).filter(function (descriptor) { return descriptor.kind !== 'check'; }).map(function (descriptor) { return { field: descriptor.name, value: String(descriptor.example) }; }),
    },
  };
}
async function __recordDemonstration(target, options) {
  options = options || {};
  var id = 'demo-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  var page = browser.page(target);
  var startedUrl = String(page.url || '');
  var steps = [];
  var running = true;
  function append(step) {
    if (!step || typeof step !== 'object') return;
    var previous = steps[steps.length - 1];
    if (step.kind === 'fill' && previous && previous.kind === 'fill' && previous.selector === step.selector) {
      steps[steps.length - 1] = step;
      return;
    }
    if (step.kind === 'navigation' && previous && previous.kind === 'navigation' && previous.url === step.url) return;
    steps.push(step);
  }
  var install = '(' + __demoInstall.toString() + ')(' + JSON.stringify({ id: id }) + ')';
  var drain = '(' + __demoDrain.toString() + ')()';
  var uninstall = '(' + __demoUninstall.toString() + ')(' + JSON.stringify({ id: id }) + ')';
  await __isolatedEval(target, install).catch(function () {});
  var lastUrl = startedUrl;
  var loop = (async function () {
    while (running) {
      await __sleep(120);
      try {
        var drained = await __isolatedEval(target, drain);
        if (drained === null) {
          // A new document starts without the recorder; install it again.
          await __isolatedEval(target, install);
        } else if (Array.isArray(drained)) {
          for (var i = 0; i < drained.length; i++) append(drained[i]);
        }
        var url = await __isolatedEval(target, 'location.href');
        if (typeof url === 'string' && url && url !== lastUrl) {
          append({ kind: 'navigation', url: url });
          lastUrl = url;
        }
      } catch (error) {}
    }
  })();
  var stop = async function () {
    if (!running) throw new Error('DEMONSTRATION_STOPPED: the recorder has already stopped');
    running = false;
    await loop.catch(function () {});
    // Drain before uninstalling: a click or fill made just before stop is still in the page's
    // buffer, and uninstalling first threw it away.
    try {
      var drained = await __isolatedEval(target, drain);
      if (Array.isArray(drained)) for (var i = 0; i < drained.length; i++) append(drained[i]);
    } catch (error) {}
    await __isolatedEval(target, uninstall).catch(function () {});
    var formatted = __demoFormat(steps, startedUrl);
    var result = { startedUrl: startedUrl, endedUrl: lastUrl, steps: steps, code: formatted.code, functionName: formatted.functionName, inputs: formatted.inputs, inputSchema: __demoSchema(formatted.inputs), redacted: formatted.redacted };
    if (options.skill !== false) result.skill = __demoSkill(result);
    return result;
  };
  return Object.freeze({
    id: id,
    startedUrl: startedUrl,
    steps: function () { return steps.slice(); },
    stop: stop,
  });
}
`;
