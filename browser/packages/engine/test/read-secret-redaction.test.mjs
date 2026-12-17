// Session-shaped query values in page links must never reach the agent: a signed-in page's own
// targets (HN logout/hide carry auth=...) showed live tokens in page.read() output. The value
// becomes REDACTED; host, path and non-secret parameters stay, and visible text is untouched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { browserDataApi } from "../dist/code-api-data.js";
import {
  browserGlanceApi,
  cleanLinkUrl,
  cleanMarkdownLinks,
  redactSecretQueryParams,
} from "../dist/code-api-glance.js";
import { browserListApi } from "../dist/code-api-list.js";
import { browserReadApi } from "../dist/code-api-read.js";

const DUMMY = "DUMMYSECRETVALUE123";

// --- __readMarkdown page-side (source-extracted, as in read-null-root.test.mjs) ---
const readersSource = readFileSync(new URL("../src/page-readers.ts", import.meta.url), "utf8");
function readMarkdownFn(document) {
  const start = readersSource.indexOf("function __readMarkdown(");
  const end = readersSource.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "__readMarkdown is still a module-level page function");
  const sandbox = {
    document,
    location: { href: "https://hn.example.test/news" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    URL,
    Object,
    Math,
    Number,
    String,
    Array,
    Set,
    JSON,
  };
  return vm.runInNewContext(`${readersSource.slice(start, end + 2)}\n__readMarkdown`, sandbox);
}
const textNode = (text) => ({ nodeType: 3, textContent: text });
function fakeEl(tag, attrs = {}, children = [], extra = {}) {
  return {
    nodeType: 1,
    tagName: tag,
    childNodes: children,
    children,
    id: "",
    className: "",
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    closest: () => null,
    querySelectorAll: () => [],
    ...extra,
  };
}
function pageWith(...bodyChildren) {
  const body = fakeEl("BODY", {}, bodyChildren);
  return { title: "Fixture", body, querySelector: () => null, querySelectorAll: () => [] };
}

test("__readMarkdown redacts session-shaped link values and keeps the rest of the URL", () => {
  const logout = fakeEl("A", { href: `/logout?auth=${DUMMY}&page=2` }, [textNode("logout")]);
  const hide = fakeEl("A", { href: `/hide?id=9&auth=${DUMMY}` }, [textNode("hide")]);
  const read = readMarkdownFn(pageWith(fakeEl("P", {}, [logout, textNode(" · "), hide])));
  const { markdown } = read({});
  assert.equal(
    markdown,
    "# Fixture\n\n[logout](https://hn.example.test/logout?auth=REDACTED&page=2) · [hide](https://hn.example.test/hide?id=9&auth=REDACTED)",
  );
  assert.ok(!markdown.includes(DUMMY), markdown);
});

test("__readMarkdown leaves benign links, query-less links and visible text byte-identical", () => {
  const item = fakeEl("A", { href: "/item?id=42&page=2" }, [textNode("item 42")]);
  const plain = fakeEl("A", { href: "/about" }, [textNode("about")]);
  const img = fakeEl("IMG", { alt: "chart", src: `/chart.png?token=${DUMMY}&w=80` });
  const read = readMarkdownFn(
    pageWith(
      fakeEl("P", {}, [item, textNode(" and "), plain, textNode(" "), img]),
      fakeEl("PRE", {}, [], {
        textContent: "OAuth callbacks use ?code=demo&token=demo as shown here",
      }),
    ),
  );
  const { markdown } = read({});
  assert.ok(markdown.includes("[item 42](https://hn.example.test/item?id=42&page=2)"), markdown);
  assert.ok(markdown.includes("[about](https://hn.example.test/about)"), markdown);
  assert.ok(
    markdown.includes("![chart](https://hn.example.test/chart.png?token=REDACTED&w=80)"),
    markdown,
  );
  // A docs page showing such a parameter as visible text keeps reading exactly as written.
  assert.ok(markdown.includes("?code=demo&token=demo"), markdown);
  assert.ok(!markdown.includes(DUMMY), markdown);
});

// --- The shared link cleaner behind glance, read lists and read Markdown ---
test("cleanLinkUrl redacts session-shaped values, strips tracking, and keeps benign params", () => {
  for (const key of [
    "auth",
    "auth_token",
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "session",
    "session_id",
    "sessionid",
    "sid",
    "sig",
    "signature",
    "code",
    "api_key",
    "secret",
    "client_secret",
    "password",
    "csrf_token",
    "xsrf",
    "jwt",
  ]) {
    const clean = cleanLinkUrl(`https://hn.example.test/x?${key}=${DUMMY}&page=2`);
    assert.ok(clean.includes(`${key}=REDACTED`), `${key}: ${clean}`);
    assert.ok(clean.includes("page=2"), `${key}: ${clean}`);
    assert.ok(!clean.includes(DUMMY), `${key}: ${clean}`);
  }
  assert.equal(
    cleanLinkUrl(`https://shop.test/item?id=7&page=2&utm_source=x&auth=${DUMMY}`),
    "https://shop.test/item?id=7&page=2&auth=REDACTED",
  );
  assert.equal(
    cleanLinkUrl("https://hn.example.test/item?id=42"),
    "https://hn.example.test/item?id=42",
  );
  assert.equal(
    cleanMarkdownLinks(`[hide](https://hn.example.test/hide?id=9&Access_Token=${DUMMY})`),
    "[hide](https://hn.example.test/hide?id=9&Access_Token=REDACTED)",
  );
});

test("redactSecretQueryParams returns a URL with no secret parameter byte-identical", () => {
  const benign = "https://hn.example.test/item?id=42&page=2&q=hello+world";
  assert.equal(redactSecretQueryParams(benign), benign);
  assert.equal(
    redactSecretQueryParams("https://hn.example.test/about"),
    "https://hn.example.test/about",
  );
  // Ordinary state/key parameters are page content, not session credentials: untouched.
  assert.equal(
    redactSecretQueryParams("https://shop.test/list?state=CA&sort=price"),
    "https://shop.test/list?state=CA&sort=price",
  );
  assert.ok(
    redactSecretQueryParams(`/logout?AUTH=${DUMMY}`).includes("AUTH=REDACTED"),
    "relative targets redact too",
  );
});

// --- page.read assembly: result url, metadata URLs and derived text ---
test("page.read redacts its url, metadata urls, markdown links and text", async () => {
  const context = vm.createContext({
    URL,
    Map,
    setTimeout,
    clearTimeout,
    __key: () => "t1",
    __tabs: new Map([["t1", { url: "https://hn.example.test/news" }]]),
    __noteRead: () => undefined,
    __call: () => Promise.resolve(null),
    __throttlePage: () => "",
    __readScrollers: () => Promise.resolve([]),
    __collectList: () => Promise.resolve(null),
    __shapePageData: async (_base, data) => data,
    artifact: async () => null,
    console: { warn() {}, log() {}, error() {}, info() {}, debug() {} },
  });
  vm.runInContext(browserDataApi, context);
  vm.runInContext(browserReadApi, context);
  vm.runInContext(browserGlanceApi, context);
  const batch = {
    expand: { clicked: [], skipped: [] },
    wait: { settled: true },
    markdown: {
      markdown: `# News\n\n[logout](https://hn.example.test/logout?auth=${DUMMY}&page=2) and enough other text on this page to read.`,
      partial: false,
      notes: [],
      chars: 120,
    },
    title: "News",
    url: `https://hn.example.test/news?auth=${DUMMY}`,
    data: {
      notes: [],
      partial: false,
      metadata: {
        url: `https://hn.example.test/news?sessionid=${DUMMY}`,
        canonical: `https://hn.example.test/story?token=${DUMMY}`,
        alternates: [{ lang: "en", url: `https://hn.example.test/story?sig=${DUMMY}` }],
      },
    },
    probe: { rows: 0, scrollers: 0, frames: 0, bodyChars: 400, shadows: [] },
  };
  const base = {
    peek: async (source) => (String(source).includes("__readBatch") ? batch : null),
    summary: async () => "",
  };
  context.__testBase = base;
  const result = await vm.runInContext(
    `__extendPageData({tabId: 1}, __testBase).read({expand: false, scrollers: false, frames: false})`,
    context,
  );
  assert.ok(!JSON.stringify(result).includes(DUMMY), "no dummy secret anywhere in the read result");
  assert.ok(result.markdown.includes("auth=REDACTED&page=2"), result.markdown);
  assert.ok(result.url.startsWith("https://hn.example.test/news?auth=REDACTED"), result.url);
  assert.equal(
    result.data.metadata.url.includes("sessionid=REDACTED"),
    true,
    result.data.metadata.url,
  );
  assert.equal(result.data.metadata.canonical.includes("token=REDACTED"), true);
  assert.equal(result.data.metadata.alternates[0].url.includes("sig=REDACTED"), true);
  assert.ok(result.text.includes("auth=REDACTED"), "derived text carries the redaction");
});

// --- glance: page url and control hrefs ---
test("page.glance redacts the page url and control hrefs", async () => {
  const context = vm.createContext({
    URL,
    __noteRead: () => undefined,
    console: { warn() {}, log() {}, error() {}, info() {}, debug() {} },
  });
  vm.runInContext(browserGlanceApi, context);
  const base = {
    inspect: async () => ({
      url: `https://hn.example.test/news?auth=${DUMMY}`,
      title: "News",
      text: `[logout](https://hn.example.test/logout?auth=${DUMMY})`,
      controls: [
        { role: "a", name: "logout", href: `https://hn.example.test/logout?auth=${DUMMY}&page=2` },
      ],
      scroll: { y: 0, height: 100, viewport: 100 },
    }),
  };
  const page = await context.__glance(base, { tabId: 1 }, {});
  assert.ok(!JSON.stringify(page).includes(DUMMY), JSON.stringify(page));
  assert.ok(page.url.includes("auth=REDACTED"), page.url);
  assert.ok(page.controls[0].href.includes("auth=REDACTED&page=2"), page.controls[0].href);
  assert.ok(page.text.includes("auth=REDACTED"), page.text);
});

// --- page.list: direct list rows get the same cleaning the read path already applied ---
test("page.list rows have session-shaped href and key values redacted", async () => {
  const context = vm.createContext({
    URL,
    console: { warn() {}, log() {}, error() {}, info() {} },
  });
  vm.runInContext(browserListApi, context);
  vm.runInContext(browserReadApi, context);
  vm.runInContext(browserGlanceApi, context);
  const href = `https://hn.example.test/logout?auth=${DUMMY}&page=2`;
  const base = {
    peek: async () => ({
      selector: "a.item",
      items: [{ key: href, text: "logout", href }],
      top: 0,
      ended: true,
      screens: 1,
      inner: false,
    }),
  };
  const list = await context.__collectList(base, null, {});
  assert.equal(list.items.length, 1);
  assert.ok(list.items[0].href.includes("auth=REDACTED&page=2"), list.items[0].href);
  assert.ok(list.items[0].key.includes("auth=REDACTED"), list.items[0].key);
  assert.ok(!JSON.stringify(list).includes(DUMMY), JSON.stringify(list));
});
