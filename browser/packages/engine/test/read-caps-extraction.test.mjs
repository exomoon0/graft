// page.read / browser.read: hidden (aria/animating/offscreen) text is extracted without
// scripts/styles, the text cap respects max, and truncation flags describe what was really cut.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { browserReadApi } from "../dist/code-api-read.js";
import { browserDataApi } from "../dist/code-api-data.js";
import { browserContextApi } from "../dist/code-api-context.js";

const source = await import("node:fs").then((fs) =>
  fs.readFileSync(new URL("../src/page-readers.ts", import.meta.url), "utf8"),
);
function readMarkdownFn(document) {
  const start = source.indexOf("function __readMarkdown(");
  const end = source.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start);
  const styleOf = (element) => {
    const style = element.getAttribute?.("style") || "";
    return {
      display: style.includes("display:none") ? "none" : "block",
      visibility: style.includes("visibility:hidden") ? "hidden" : "visible",
      animationName: style.includes("animation:") ? "reveal" : "none",
      transitionProperty: "none",
      contentVisibility: "visible",
      opacity: "1",
    };
  };
  const sandbox = {
    document,
    location: { href: "https://x.test/" },
    getComputedStyle: styleOf,
    URL,
    Object,
    Math,
    Number,
    String,
    Array,
    Set,
    JSON,
  };
  return vm.runInNewContext(`${source.slice(start, end + 2)}\n__readMarkdown`, sandbox);
}

test("__readMarkdown extracts aria-hidden, animating and offscreen text but never scripts/styles", () => {
  const { document } = parseHTML(`<!doctype html><html><head><title>X page</title></head><body>
    <main>
      <h1>Heading</h1>
      <p>Visible paragraph.</p>
      <div aria-hidden="true"><p>ARIA hidden but visible text.</p></div>
      <div style="visibility:hidden;animation: reveal 1s"><p>Animated reveal text.</p></div>
      <div style="opacity:0;transform:translateX(-9999px)"><p>Offscreen faded text.</p></div>
      <div hidden><article data-testid="tweet"><p>Hidden behind show more.</p></article></div>
      <script>const secretScript = "Not readable";</script>
      <style>.hidden { color: red; }</style>
    </main></body></html>`);
  const read = readMarkdownFn(document);
  const result = read({});
  assert.match(result.markdown, /Visible paragraph/);
  assert.match(result.markdown, /ARIA hidden but visible text/);
  assert.match(result.markdown, /Animated reveal text/);
  assert.match(result.markdown, /Offscreen faded text/);
  assert.doesNotMatch(result.markdown, /Not readable|\.hidden \{|secretScript/);
  assert.doesNotMatch(result.markdown, /Hidden behind show more/);
  assert.equal(result.partial, true);
  assert.ok(result.notes.some((note) => /hidden behind Show more/.test(note)));
  const cut = read({ max: 60 });
  assert.ok(cut.markdown.length <= 60, String(cut.markdown.length));
  assert.equal(cut.partial, true);
  assert.ok(cut.notes.some((note) => /cut at 60/.test(note)));
});

function readContext() {
  const context = vm.createContext({
    URL,
    Date,
    Math,
    Promise,
    Error,
    String,
    JSON,
    setTimeout,
    clearTimeout,
    __key: () => "tab-1|https://x.test/",
    __tabs: new Map([["tab-1", { url: "https://x.test/" }]]),
    __noteRead: () => undefined,
    __call: () => Promise.resolve(null),
    __shapePageData: async (_base, data) => data,
    __cleanMarkdownLinks: (markdown) => markdown,
    artifact: async (_name, value) => ({
      path: "/tmp/full-read.json",
      bytes: String(value).length,
    }),
  });
  vm.runInContext(browserDataApi, context);
  vm.runInContext(browserReadApi, context);
  return context;
}

test("__readCap trims an oversized data blob without cutting or calling Markdown partial", async () => {
  const context = readContext();
  const markdown = "# X about\n\n" + "About this page. ".repeat(120);
  const result = await vm.runInContext(
    `(async () => {
      const result = {
        url: "https://x.com/about",
        title: "X about",
        markdown: ${JSON.stringify(markdown)},
        data: { huge: "x".repeat(300000) },
        list: null,
        partial: false,
        notes: []
      };
      await __readCap(result, 200000);
      return result;
    })()`,
    context,
  );
  assert.equal(result.markdown, markdown, "Markdown under max is untouched");
  assert.doesNotMatch(result.markdown, /\[PARTIAL:/);
  assert.equal(result.partial, true, "omitting oversized data is reported as partial");
  assert.match(result.data.note, /data omitted/);
  assert.ok(result.notes.some((note) => /data omitted/.test(note)));
  assert.ok(result.notes.some((note) => /full read/.test(note)));
  assert.equal(typeof result.artifact, "string");
  assert.ok(JSON.stringify(result).length <= 200000);
});

test("__readCap keeps Markdown within max and marks textTruncated only when text is cut", async () => {
  const context = readContext();
  const long = "word ".repeat(5000);
  const result = await vm.runInContext(
    `(async () => {
      const result = {
        url: "https://x.test/",
        title: "Long",
        markdown: ${JSON.stringify(long)},
        data: null,
        list: null,
        partial: false,
        notes: []
      };
      await __readCap(result, 1000);
      return result;
    })()`,
    context,
  );
  assert.ok(result.markdown.length <= 1000, String(result.markdown.length));
  assert.ok(JSON.stringify(result).length <= 1000, String(JSON.stringify(result).length));
  assert.equal(result.textTruncated, true);
  assert.equal(result.partial, true);
  assert.ok(result.notes.some((note) => /cut at 1000/.test(note)));
});

async function browserRead(options = {}, readOptions = {}) {
  const readResult = {
    markdown: "# Page\n\nComplete text. ".repeat(20),
    text: "# Page\n\nComplete text. ".repeat(20),
    partial: false,
    notes: [],
    title: "Page",
    ...options,
  };
  const page = {
    read: async () => readResult,
    url: () => "https://x.test/page",
    title: async () => "Page",
    close: async () => undefined,
  };
  const context = vm.createContext({
    URL,
    Date,
    Math,
    Promise,
    Error,
    String,
    JSON,
    console,
    browser: { openTab: async () => page },
  });
  vm.runInContext(browserContextApi, context);
  return context.__readUrl("https://x.test/page", readOptions);
}

test("browser.read reports truncated only for real text cuts, not omitted embedded data", async () => {
  const complete = await browserRead({
    partial: true,
    notes: ["data omitted here; full read saved", "the full read is saved as /tmp/full.json"],
  });
  assert.equal(complete.truncated, false);
  assert.doesNotMatch(complete.markdown, /\[PARTIAL:/);
  assert.equal(complete.markdown, "# Page\n\nComplete text. ".repeat(20));

  const cut = await browserRead({ textTruncated: true, partial: true });
  assert.equal(cut.truncated, true);

  const veryLong = await browserRead(
    {
      markdown: "a".repeat(5000),
      text: "a".repeat(5000),
    },
    { max: 1000 },
  );
  assert.equal(veryLong.truncated, true);
  assert.ok(veryLong.markdown.length <= 1000, String(veryLong.markdown.length));
  assert.ok(veryLong.text.length <= 1000, String(veryLong.text.length));
});
