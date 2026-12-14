// page.form() extraction (code-api-form.ts), the name-first find behind page.fillForm, and the
// submit ladder's zero-change rule with mocked browser calls. Page-side functions are sliced out
// of the realm APIs exactly as the controls-activate test does, so the tested code is the shipped
// code. Boxes are stubbed because linkedom has no layout; computed style reads the inline style,
// which is how the hidden fixtures hide.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { browserControlsApi } from "../dist/code-api-controls.js";
import { browserFormApi } from "../dist/code-api-form.js";

const styleOf = (el) => {
  const style = el.getAttribute?.("style") ?? "";
  return {
    display: /display\s*:\s*none/.test(style) ? "none" : "block",
    visibility: /visibility\s*:\s*hidden/.test(style) ? "hidden" : "visible",
  };
};

function load(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("*"))
    el.getBoundingClientRect = () => ({
      width: 10,
      height: 10,
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
      x: 0,
      y: 0,
    });
  const run = new Function(
    "document",
    "getComputedStyle",
    "Event",
    `${pageSide("function __pageFormCollect(", "\n// Page-side: the submit ladder's")}; return __pageFormCollect;`,
  )(document, styleOf, Event);
  return { document, collect: (arg = {}) => run(arg) };
}

function pageSide(startMarker, endMarker) {
  const start = browserFormApi.indexOf(startMarker);
  const end = browserFormApi.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `slice ${startMarker}`);
  return browserFormApi.slice(start, end);
}

const FIXTURE = `
<form id="login" action="/login" method="post">
  <label>Username <input name="username" value="ada"></label>
  <span id="eml">Email address</span>
  <input id="em" name="email" type="email" aria-labelledby="eml" aria-label="Wrong" placeholder="you@x.test" value="a@b.c" required>
  <input name="code" aria-label="Code" placeholder="Code hint">
  <input name="nick" placeholder="Nickname" title="Ignored title">
  <input name="token2" title="Token title">
  <label>Country <select name="country"><option value="ca">Canada</option><option value="in" selected>India</option></select></label>
  <fieldset><legend>Plan</legend>
    <label><input type="radio" name="plan" value="free"> Free</label>
    <label><input type="radio" name="plan" value="pro" checked> Pro</label>
  </fieldset>
  <label><input type="checkbox" name="agree" checked> I agree</label>
  <input name="secret" type="password" value="hunter2x">
  <input name="ghost" value="boo" style="display:none">
  <input name="off" value="no" disabled>
  <input type="hidden" name="csrf" value="t">
  <input type="submit" name="go" value="Log in">
</form>
<form id="survey">
  <input name="topic" placeholder="Topic">
  <button type="button" disabled>Later</button>
  <button>Send survey</button>
</form>
<div style="display:none"><form id="hiddenform"><input name="x"></form></div>
<input name="searchq" type="search" placeholder="Search">`;

const byName = (form, name) => form.fields.find((field) => field.name === name);

test("page.form lists typed fields per form, labels by stated precedence, submits described", () => {
  const { collect } = load(FIXTURE);
  const forms = collect();
  assert.deepEqual(
    forms.map((form) => form.selector),
    ["#login", "#survey", null],
  );
  const [login, survey, loose] = forms;
  assert.equal(login.method, "post");
  assert.match(login.action, /\/login$/);
  // Label precedence: aria-labelledby beats aria-label, placeholder and the rest.
  assert.deepEqual((({ label, labelSource }) => ({ label, labelSource }))(byName(login, "email")), {
    label: "Email address",
    labelSource: "aria-labelledby",
  });
  assert.equal(byName(login, "code").label, "Code");
  assert.equal(byName(login, "code").labelSource, "aria-label");
  assert.equal(byName(login, "username").label, "Username");
  assert.equal(byName(login, "username").labelSource, "label");
  assert.equal(byName(login, "nick").label, "Nickname");
  assert.equal(byName(login, "nick").labelSource, "placeholder");
  assert.equal(byName(login, "token2").label, "Token title");
  assert.equal(byName(login, "token2").labelSource, "title");
  const email = byName(login, "email");
  assert.equal(email.type, "email");
  assert.equal(email.currentValue, "a@b.c");
  assert.equal(email.required, true);
  const country = byName(login, "country");
  assert.equal(country.type, "select");
  assert.equal(country.currentValue, "in");
  assert.deepEqual(country.selected, ["India"]);
  assert.deepEqual(country.options, [
    { value: "ca", label: "Canada" },
    { value: "in", label: "India", selected: true },
  ]);
  const free = byName(login, "plan");
  assert.equal(free.type, "radio");
  assert.equal(free.currentValue, "");
  assert.equal(free.group, "Plan");
  assert.deepEqual(free.options, [
    { value: "free", label: "Free" },
    { value: "pro", label: "Pro", checked: true },
  ]);
  const pro = login.fields.filter((field) => field.name === "plan")[1];
  assert.equal(pro.checked, true);
  assert.equal(pro.currentValue, "pro");
  const agree = byName(login, "agree");
  assert.equal(agree.type, "checkbox");
  assert.equal(agree.currentValue, true);
  assert.equal(agree.checked, true);
  // A live password is masked, never handed back.
  assert.equal(byName(login, "secret").currentValue, "[8 characters, hidden]");
  assert.ok(!JSON.stringify(forms).includes("hunter2x"));
  // Hidden, disabled and hidden-type fields and the hidden form stay out by default.
  for (const gone of ["ghost", "off", "csrf"]) assert.equal(byName(login, gone), undefined, gone);
  assert.ok(!forms.some((form) => form.id === "hiddenform"));
  assert.deepEqual(
    (({ text, type, tag, disabled }) => ({ text, type, tag, disabled }))(login.submit),
    { text: "Log in", type: "submit", tag: "input", disabled: false },
  );
  assert.equal(survey.submit.text, "Send survey");
  assert.equal(loose.where, "no form");
  assert.deepEqual(
    loose.fields.map((field) => field.name),
    ["searchq"],
  );
  const withDisabled = collect({ includeDisabled: true });
  assert.equal(byName(withDisabled[0], "off").disabled, true);
  assert.equal(byName(withDisabled[0], "csrf"), undefined, "hidden-type inputs are never fields");
});

test("page.form on a page with no fields is an empty list", () => {
  const { collect } = load("<p>Nothing to fill.</p>");
  assert.deepEqual(collect(), []);
});

// The pure realm helpers between __FORM_ZERO_MS and __formListPage, evaluated as shipped.
function realm() {
  const start = browserFormApi.indexOf("var __FORM_ZERO_MS");
  const end = browserFormApi.indexOf("async function __formListPage(", start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({ setTimeout, clearTimeout });
  vm.runInContext(browserFormApi.slice(start, end), context);
  return (name) => vm.runInContext(name, context);
}

const FIELDS = [
  { name: "user_email", label: "Email address", type: "email", formIndex: 0 },
  { name: "email", label: "Email", type: "email", formIndex: 0 },
  { name: "plan", label: "Free", type: "radio", value: "free", formIndex: 0 },
  { name: "plan", label: "Pro", type: "radio", value: "pro", formIndex: 0 },
  { name: "coupon", label: "Coupon code", type: "text", formIndex: 1 },
  { name: "coupon2", label: "Coupon code", type: "text", formIndex: 1 },
];

test("fillForm keys resolve name first, then normalized label, radios as one field", () => {
  const resolve = realm()("__resolveFormField");
  // An exact name beats another field whose label is the same word.
  assert.equal(resolve(FIELDS, "email", "a@b.c", false).field.name, "email");
  assert.equal(resolve(FIELDS, "user_email", "a@b.c", false).field.name, "user_email");
  // Normalized separators and case agree.
  assert.equal(resolve(FIELDS, "User Email", "a@b.c", false).field.name, "user_email");
  assert.equal(resolve(FIELDS, "email address", "a@b.c", false).field.name, "user_email");
  // A unique partial label still resolves; with {exact: true} it does not.
  assert.equal(resolve(FIELDS, "mail add", "a@b.c", false).field.name, "user_email");
  assert.equal(resolve(FIELDS, "mail add", "a@b.c", true).status, "none");
  assert.equal(resolve(FIELDS, "coupon", "X", false).field.name, "coupon");
  // Two fields with one label are ambiguous, never a guess.
  const clash = resolve(FIELDS, "Coupon code", "X", false);
  assert.equal(clash.status, "ambiguous");
  assert.deepEqual(
    clash.candidates.map((field) => field.name),
    ["coupon", "coupon2"],
  );
  // A radio group is one field: a string picks its option.
  const picked = resolve(FIELDS, "plan", "pro", false);
  assert.equal(picked.status, "one");
  assert.equal(picked.radioValue, "pro");
  assert.equal(resolve(FIELDS, "plan", "enterprise", false).status, "badvalue");
  assert.equal(resolve(FIELDS, "plan", true, false).status, "ambiguous");
  assert.equal(resolve(FIELDS, "missing", "x", false).status, "none");
});

test("the page-side find puts a stocked name ahead of a colliding label", () => {
  const start = browserControlsApi.indexOf("function __pageControls(");
  const end = browserControlsApi.indexOf("\n// Frames worth reading", start);
  const source = browserControlsApi.slice(start, end);
  const { document } = parseHTML(
    `<!doctype html><html><body>
      <label>Email address <input name="user_email"></label>
      <label>Email <input name="email"></label>
      <label><input type="radio" name="color" value="red"> Red</label>
      <label><input type="radio" name="color" value="blue"> Blue</label>
    </body></html>`,
  );
  for (const el of document.querySelectorAll("*"))
    el.getBoundingClientRect = () => ({
      width: 10,
      height: 10,
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
      x: 0,
      y: 0,
    });
  const run = new Function(
    "document",
    "getComputedStyle",
    "Event",
    `${source}; return (arg) => __pageControls(arg);`,
  )(document, styleOf, Event);
  const named = run({ mode: "find", token: "t1", find: { label: "Email", name: "user_email" } });
  assert.equal(named.count, 1);
  assert.equal(named.control.name, "user_email");
  const normalized = run({ mode: "find", token: "t2", find: { name: "User Email" } });
  assert.equal(normalized.control?.name, "user_email");
  const radio = run({ mode: "find", token: "t3", find: { name: "color", value: "blue" } });
  assert.equal(radio.count, 1);
  assert.equal(radio.control.value, "blue");
});

const snap = (over = {}) => ({
  url: "https://x.test/form",
  hash: "h1",
  htmlLen: 100,
  requests: 1,
  ...over,
});

test("zero change means same URL, fingerprint and requests, with no confirmed evidence", () => {
  const zero = realm()("__zeroChanged");
  assert.equal(zero(snap(), snap(), { effect: "suspected_noop" }), true);
  assert.equal(zero(snap(), snap({ requests: 2 }), { effect: "unverifiable" }), false);
  assert.equal(zero(snap(), snap({ hash: "h2" }), { effect: "suspected_noop" }), false);
  assert.equal(zero(snap(), snap({ url: "https://x.test/done" }), null), false);
  assert.equal(zero(snap(), snap(), { effect: "confirmed" }), false);
  assert.equal(
    zero(snap(), snap(), { effect: "suspected_noop", receipt: { requests: [{}] } }),
    false,
  );
});

test("the ladder clicks by coordinates only after a proven zero change, and never twice", async () => {
  const ladder = realm()("__submitLadder");
  // Element click changes the page: no coordinate click, no second submit.
  {
    const calls = [];
    let page = snap();
    const deps = {
      label: "Continue",
      intervalMs: 1,
      snapshot: async () => page,
      clickElement: async () => {
        calls.push("element");
        page = snap({ hash: "h2" });
        return { effect: "suspected_noop" };
      },
      clickCoordinate: async () => {
        calls.push("coordinate");
        return { effect: "confirmed" };
      },
    };
    const done = await ladder(deps, 60);
    assert.deepEqual(JSON.parse(JSON.stringify(done)), { via: "element", attempts: 1 });
    assert.deepEqual(calls, ["element"]);
  }
  // Element click changes nothing, coordinate click does: exactly that sequence.
  {
    const calls = [];
    let page = snap();
    const deps = {
      label: "Continue",
      intervalMs: 1,
      snapshot: async () => page,
      clickElement: async () => (calls.push("element"), { effect: "suspected_noop" }),
      clickCoordinate: async () => {
        calls.push("coordinate");
        page = snap({ hash: "h2" });
        return { effect: "unverifiable" };
      },
    };
    const done = await ladder(deps, 60);
    assert.deepEqual(JSON.parse(JSON.stringify(done)), { via: "coordinate", attempts: 2 });
    assert.deepEqual(calls, ["element", "coordinate"]);
  }
  // Both change nothing: a structured error naming the legacy pattern, nothing faked.
  {
    const calls = [];
    const deps = {
      label: "Continue",
      intervalMs: 1,
      snapshot: async () => snap(),
      clickElement: async () => (calls.push("element"), { effect: "suspected_noop" }),
      clickCoordinate: async () => (calls.push("coordinate"), { effect: "suspected_noop" }),
    };
    await assert.rejects(ladder(deps, 30), (error) => {
      assert.match(error.message, /^FORM_SUBMIT_NO_RESPONSE:/);
      assert.match(error.message, /coordinate pointer click/);
      assert.match(error.message, /javascript:void\(0\)/);
      assert.match(error.message, /Nothing was submitted twice/);
      return true;
    });
    assert.deepEqual(calls, ["element", "coordinate"]);
  }
});

// Kept out of the ladder cases above: the request-delta rule alone stops the fallback.
test("a request after the element click counts as change even with no visible delta", async () => {
  const ladder = realm()("__submitLadder");
  let page = snap();
  const deps = {
    label: "Continue",
    intervalMs: 1,
    snapshot: async () => page,
    clickElement: async () => {
      page = snap({ requests: 2 });
      return { effect: "unverifiable" };
    },
    clickCoordinate: async () => assert.fail("coordinate click must not run"),
  };
  assert.deepEqual(JSON.parse(JSON.stringify(await ladder(deps, 60))), {
    via: "element",
    attempts: 1,
  });
});
