// The packaged patches-design skill and its example Patch: front matter and install
// instructions, the loopback api shapes and security rules the skill must teach, and
// the example's own surface (relative fetches only, textContent rendering, no writes).
// File and refresh checks - the serving behaviour lives in the daemon example test.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  refresh,
  formatValue,
  latestEntries,
  rowsFromData,
} from "../examples/patches/watcher-dashboard/app.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const skillPath = join(root, "skills", "patches-design", "SKILL.md");
const exampleDir = join(root, "examples", "patches", "watcher-dashboard");
const read = (path) => readFileSync(path, "utf8");

test("the patches-design skill is packaged where agents and setup look for skills", () => {
  const skill = read(skillPath);
  assert.match(skill, /^---\nname: patches-design\ndescription: .+\n---\n/m);
  assert.match(skill, /graft skill install skills\/patches-design/);
  assert.match(skill, /graft install/);
  assert.match(skill, /~\/\.agents\/skills/);
  assert.match(skill, /~\/\.claude\/skills/);
  assert.match(skill, /examples\/patches\/watcher-dashboard/);
  assert.match(skill, /examples\/patches\/shopping-comparison/);
  assert.match(skill, /variant-id parameters/);
  const gitignore = read(join(root, ".gitignore"));
  assert.match(gitignore, /^!\/skills\/patches-design\/SKILL\.md$/m);
  assert.match(gitignore, /^!\/examples\/patches\/watcher-dashboard\/README\.md$/m);
});

test("the skill teaches the serving rules, the slug rule and finding the link", () => {
  const skill = read(skillPath);
  assert.match(skill, /\^\[a-z0-9\]\(/);
  assert.match(skill, /1-64 chars/);
  assert.match(skill, /index\.html.*required/);
  assert.match(skill, /GET\/HEAD only/);
  assert.match(skill, /no directory listing/);
  assert.match(skill, /no dotfiles/);
  assert.match(skill, /symlinked slug or file escaping/);
  assert.match(skill, /graft patches open <slug>/);
  assert.match(skill, /patches-connection\.json/);
  assert.match(skill, /help\('patches'\)/);
  // The two kinds: a Boost is not a local Patch page.
  assert.match(skill, /single-site Boost/);
  assert.match(skill, /browser\.boosts/);
});

test("the skill teaches both loopback endpoints and the zero-token refresh", () => {
  const skill = read(skillPath);
  assert.match(skill, /POST \/patches\/api\/site-call/);
  assert.match(skill, /\{site, operation, params\}/);
  assert.match(skill, /provenance:\{site, operation, effect, latencyMs\}/);
  assert.match(skill, /GET \/patches\/api\/watchers\?routineId=&lastN=/);
  assert.match(
    skill,
    /\{watchers: \[\{routineId, title, enabled, nextDueAt, updatedAt, latest, history\}\]\}/,
  );
  assert.match(skill, /zero model tokens/);
  assert.match(skill, /Sec-Fetch-Site: same-origin/);
  assert.match(skill, /refused 403/);
  assert.match(
    skill,
    /re-running that collector|re-running your collector|re-running the collector/,
  );
  assert.match(skill, /lastN.*defaults to 10.*caps at 100/);
});

test("the skill states the read-only security rules and design states", () => {
  const skill = read(skillPath);
  assert.match(skill, /never fetch\s+arbitrary URLs/i);
  assert.match(skill, /relative, same-origin.*URLs|relative fetch URLs only/);
  assert.match(skill, /textContent/);
  assert.match(skill, /Never use `innerHTML` with api\s+data/);
  assert.match(skill, /No credentials, tokens or session values/);
  assert.match(skill, /read-only \*\*by allowlist\*\*/);
  // Loading, empty and error states plus accessible polish are part of the design brief.
  assert.match(skill, /loading/);
  assert.match(skill, /empty/);
  assert.match(skill, /Never show error messages/);
  assert.match(skill, /reject late results/);
  assert.match(skill, /computed font/);
  assert.match(skill, /aria-live/);
  assert.match(skill, /prefers-reduced-motion/);
  assert.match(skill, /focus-visible|:focus-visible/);
  assert.match(skill, /<noscript>/);
});

test("the example patch is a complete self-contained page with accessible structure", () => {
  for (const file of ["index.html", "app.js", "style.css", "README.md"])
    assert.equal(existsSync(join(exampleDir, file)), true, file);
  const html = read(join(exampleDir, "index.html"));
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /<title>.+<\/title>/);
  assert.match(html, /<header/);
  assert.match(html, /<main id="main"/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.doesNotMatch(html, /role="alert"/);
  assert.match(html, /watchers-freshness/);
  assert.match(html, /items-freshness/);
  assert.match(html, /id="refresh"/);
  assert.match(html, /id="watchers-empty"/);
  assert.match(html, /id="items-empty"/);
  assert.match(html, /<noscript>/);
  assert.match(html, /href="style\.css"/);
  assert.match(html, /src="app\.js"/);
  const css = read(join(exampleDir, "style.css"));
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /auto-fit/);
});

test("example helpers flatten rows and format values as plain text, never markup", () => {
  const evil = '<img src=x onerror="alert(1)">';
  assert.deepEqual(rowsFromData([1, 2]), [1, 2]);
  assert.deepEqual(rowsFromData({ rows: [1] }), [1]);
  assert.deepEqual(rowsFromData({ items: [2] }), [2]);
  assert.deepEqual(rowsFromData({ results: [3] }), [3]);
  assert.throws(() => rowsFromData({ other: [4] }), TypeError);
  assert.throws(() => rowsFromData(null), TypeError);
  // A hostile string stays a string: the page puts it in textContent, so it can
  // never become an element. formatValue must not decorate or execute it.
  assert.equal(formatValue(evil), evil);
  assert.equal(formatValue(42), "42");
  assert.equal(formatValue(null), "—");
  assert.equal(formatValue({ a: 1 }), '{"a":1}');
  assert.deepEqual(latestEntries({ latest: { price: 42, note: evil } }), [
    ["price", "42"],
    ["note", evil],
  ]);
  assert.deepEqual(latestEntries({}), []);
  assert.deepEqual(latestEntries(null), []);
});

test("the example fetches only the two relative api endpoints and never writes", () => {
  const js = read(join(exampleDir, "app.js"));
  const fetches = [...js.matchAll(/fetch\(\s*([^,)]+)/g)].map((match) => match[1].trim());
  assert.deepEqual(fetches.sort(), [
    '"/patches/api/site-call"',
    '"/patches/api/watchers?lastN=10"',
  ]);
  // No absolute or cross-origin fetch target, no HTML injection, no eval, no storage secrets.
  assert.doesNotMatch(js, /fetch\(\s*["'`]https?:/);
  assert.doesNotMatch(js, /innerHTML|outerHTML|document\.write|eval\(|new Function/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
  assert.match(js, /textContent/);
  assert.match(js, /SITE_PARAMS|params:/);
  // Empty and error states are rendered from the answers, not assumed.
  assert.match(js, /No watchers|watchers-empty/);
  assert.doesNotMatch(js, /error\.textContent|reason\.message/);
  const readme = read(join(exampleDir, "README.md"));
  assert.match(readme, /graft patches open watcher-dashboard/);
  assert.match(readme, /zero model\s+tokens/);
});

test("refresh isolates failed reads, preserves local freshness and recovers", async (t) => {
  const nodes = new Map();
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const get = (id) => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        hidden: true,
        replaceChildren() {},
        setAttribute(name, value) {
          this[name] = value;
        },
        removeAttribute(name) {
          if (name === "datetime") delete this.dateTime;
        },
      });
    }
    return nodes.get(id);
  };
  globalThis.document = { getElementById: get };
  let watchers = globalThis.Response.json({ watchers: [] });
  let items = globalThis.Response.json({ error: "private diagnostic" }, { status: 502 });
  globalThis.fetch = async (url) => (url.includes("watchers") ? watchers : items);
  await refresh();
  const stamp = get("watchers-freshness").dateTime;
  assert.ok(stamp);
  assert.equal(get("watchers-empty").hidden, false);
  assert.equal(get("items-empty").hidden, true);
  assert.equal(get("items-freshness").textContent, "No reading yet");
  watchers = new globalThis.Response("invalid");
  items = globalThis.Response.json({ data: [] });
  await refresh();
  assert.equal(get("watchers-freshness").dateTime, stamp);
  assert.equal(get("items-empty").hidden, false);
  assert.ok(get("items-freshness").dateTime);
  watchers = globalThis.Response.json({ watchers: [] });
  items = globalThis.Response.json({ data: { unknown: [] } });
  await refresh();
  assert.equal(get("items-empty").hidden, true);
  assert.equal(get("items-freshness").dateTime, undefined);
  assert.equal(get("items-list")["aria-busy"], "false");
  assert.equal(get("refresh").disabled, false);
  assert.doesNotMatch(JSON.stringify([...nodes]), /private diagnostic/);
});
