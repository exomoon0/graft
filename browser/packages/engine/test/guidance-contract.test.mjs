// Every runtime call the agent text names must exist in the runtime: guidance can never promise
// a method the engine does not have (the drift that sent agents to calls that throw).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const here = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const engine = join(here, "..");
const browserRoot = join(engine, "..", "..");
const repo = join(browserRoot, "..");

function read(path) {
  return readFileSync(path, "utf8");
}

/** The runtime's source: every code-api module (they hold the realm's code as strings). */
function runtimeSource() {
  const src = join(engine, "src");
  return readdirSync(src)
    .filter((name) => /^code-api.*\.ts$/.test(name) && name !== "code-api-help.ts")
    .map((name) => read(join(src, name)))
    .join("\n");
}

/** What the agent reads: shared sections, tool guidance, primer, Graft-only parts, help topics. */
function agentText() {
  const docs = join(browserRoot, "docs", "agent");
  const sections = join(docs, "sections");
  const parts = join(repo, "skills", "graft", "parts");
  return [
    ...readdirSync(sections).map((name) => read(join(sections, name))),
    read(join(docs, "guidance.md")),
    read(join(docs, "primer-browserkit.md")),
    ...readdirSync(parts).map((name) => read(join(parts, name))),
    ...(existsSync(join(repo, "packages", "pi-adapter", "guidance-extra.md"))
      ? [read(join(repo, "packages", "pi-adapter", "guidance-extra.md"))]
      : []),
    read(join(engine, "src", "code-api-help.ts")),
    packText(),
  ].join("\n");
}

function packText() {
  const packs = join(browserRoot, "docs", "agent", "packs");
  if (!existsSync(packs)) return "";
  return readdirSync(packs)
    .map((name) => read(join(packs, name)))
    .join("\n");
}

// Names the text uses for something other than a runtime method (a result field, an option,
// a page's own JS, a CLI word).
const NOT_METHODS = new Set(["example", "com", "md", "json", "ts", "js", "in", "co"]);

// Calls on the realm's globals, nested ones too (page.network.waitFor(, browser.job.status():
// keyed by the whole chain, checked by the last name.
function namedCalls(text) {
  const found = new Map();
  const pattern =
    /\b(page|browser|bu|site|siteMapper|google|tables|skills|watcher)((?:\.[A-Za-z_$][\w$]*)+)\s*\(/g;
  for (const match of text.matchAll(pattern)) {
    const names = match[2].slice(1).split(".");
    const name = names[names.length - 1];
    if (names.some((part) => NOT_METHODS.has(part))) continue;
    const key = `${match[1]}.${names.join(".")}`;
    if (!found.has(key)) found.set(key, name);
  }
  return found;
}

function defined(source, name) {
  const escaped = name.replace(/\$/g, "\\$");
  return new RegExp(
    `(^|[\\s,{(])['"]?${escaped}['"]?\\s*:|\\.${escaped}\\s*=|\\b${escaped}\\s*\\([^()]*\\)\\s*\\{|function\\s+${escaped}\\b`,
    "m",
  ).test(source);
}

test("every runtime call named in the agent text exists in the runtime", () => {
  const source = runtimeSource();
  const missing = [...namedCalls(agentText())]
    .filter(([, name]) => !defined(source, name))
    .map(([call]) => call);
  assert.deepEqual(missing, [], `agent text names calls the runtime lacks: ${missing.join(", ")}`);
});

test("the agent text never tells the agent to attach a tab before using it", () => {
  assert.doesNotMatch(agentText(), /attach (it|a tab|the tab) first/i);
});

test("every error code named in the agent text is one the engine can raise", () => {
  // Codes come from errors.ts, sign-in reasons from the engine and the credentials package, and
  // boost save warnings from the boost engine's checks.
  const errors = [
    ...["protocol/src", "engine/src", "credentials/src", "boosts/src/shared"].map((dir) =>
      join(browserRoot, "packages", dir),
    ),
    join(repo, "apps", "cli", "src"),
    join(repo, "packages", "protocol", "src"),
  ]
    .flatMap((dir) =>
      readdirSync(dir, { recursive: true })
        .filter((name) => name.endsWith(".ts") && !name.endsWith("code-api-help.ts"))
        .map((name) => read(join(dir, name))),
    )
    .join("\n");
  const codes = new Set(
    [...agentText().matchAll(/`([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)`|\b([A-Z]+_[A-Z_]{3,})\b/g)].map(
      (match) => match[1] ?? match[2],
    ),
  );
  codes.delete("HELP_TOPICS"); // the help file's own export name
  const missing = [...codes].filter((code) => !errors.includes(code));
  assert.deepEqual(
    missing,
    [],
    `agent text names codes the engine never raises: ${missing.join(", ")}`,
  );
});

// Outside agents read the skill sections; the guidance every browser_code surface carries is
// guidance.md, its extra text (when the pi-adapter surface exists) and help(). Whatever the
// skill teaches must reach that guidance too, by one of those.
test("every call the skill teaches reaches the browser_code guidance (guidance or help)", () => {
  const docs = join(browserRoot, "docs", "agent");
  const sections = join(docs, "sections");
  const skill = readdirSync(sections)
    .map((name) => read(join(sections, name)))
    .join("\n");
  const own = [
    read(join(docs, "guidance.md")),
    ...(existsSync(join(repo, "packages", "pi-adapter", "guidance-extra.md"))
      ? [read(join(repo, "packages", "pi-adapter", "guidance-extra.md"))]
      : []),
    read(join(engine, "src", "code-api-help.ts")),
    packText(),
  ].join("\n");
  const missing = [...namedCalls(skill).keys()].filter((call) => !own.includes(call));
  assert.deepEqual(missing, [], `the skill teaches calls the guidance never hears of: ${missing}`);
});

// help(topic) names in the agent text are real topics (or aliases), and the topic list the tool
// guidance gives is exactly the runtime's.
test("every help topic the agent text names exists, and guidance lists them all", async () => {
  const { HELP_TOPICS } = await import("../dist/code-api-help.js");
  const topics = Object.keys(HELP_TOPICS);
  const helpSource = read(join(engine, "src", "code-api-help.ts"));
  const aliasText = /var __helpAliases = \{([^}]*)\}/.exec(helpSource)[1];
  const aliases = [...aliasText.matchAll(/(\w+): '(\w+)'/g)];
  for (const [, alias, target] of aliases) {
    assert.ok(topics.includes(target), `help alias ${alias} points at missing topic ${target}`);
    assert.ok(!topics.includes(alias), `help alias ${alias} is shadowed by a topic of that name`);
  }
  const known = new Set([...topics, ...aliases.map((match) => match[1])]);
  const named = [...agentText().matchAll(/help\(\s*['"]([\w-]+)['"]/g)].map((match) => match[1]);
  const unknown = [...new Set(named.filter((name) => !known.has(name.toLowerCase())))];
  assert.deepEqual(unknown, [], `agent text names help topics that do not exist: ${unknown}`);
  const guidance = read(join(browserRoot, "docs", "agent", "guidance.md"));
  const listed = /help\(\) lists topics \(([^)]*)\)/.exec(guidance)[1].split(/,\s*/);
  assert.deepEqual([...listed].sort(), [...topics].sort(), "guidance.md's help() topic list");
});

test("help('patches') is present and teaches the static page rules", async () => {
  const { HELP_TOPICS } = await import("../dist/code-api-help.js");
  assert.ok(HELP_TOPICS.patches, "the patches topic exists");
  // The real resolved roots per platform, never an invented home folder.
  assert.match(HELP_TOPICS.patches, /Library\/Application Support\/Graft\/data/);
  assert.match(HELP_TOPICS.patches, /\.local\/share\/graft\/data/);
  assert.match(HELP_TOPICS.patches, /LOCALAPPDATA/);
  assert.doesNotMatch(HELP_TOPICS.patches, /\.graft\//);
  assert.match(HELP_TOPICS.patches, /\^\[a-z0-9\]\(/);
  assert.match(HELP_TOPICS.patches, /index\.html.*required/);
  assert.match(HELP_TOPICS.patches, /GET\/HEAD only/);
  assert.match(HELP_TOPICS.patches, /no directory listing/);
  assert.match(HELP_TOPICS.patches, /no dotfiles/);
  assert.match(HELP_TOPICS.patches, /symlinked slug or file escaping/);
});

test("Patch guidance documents the live api refresh path, not a bare promise", () => {
  const text = agentText();
  // The old wording claimed zero-token refreshes with no mechanism behind them.
  assert.doesNotMatch(text, /refreshes run local, 0 tokens/);
  assert.doesNotMatch(text, /refreshes run locally at zero tokens/);
  // The shipped path: a page fetches the patches api on its own origin; anything
  // without a mapped read is refreshed by re-running the collector.
  assert.match(text, /\/patches\/api\/site-call/);
  assert.match(text, /\/patches\/api\/watchers/);
  assert.match(text, /re-running (your|its) collector/);
});

test("help('watchers') is present and teaches watcher.history", async () => {
  const { HELP_TOPICS } = await import("../dist/code-api-help.js");
  assert.ok(HELP_TOPICS.watchers, "the watchers topic exists");
  assert.match(HELP_TOPICS.watchers, /watcher\.history\(name/);
  assert.match(HELP_TOPICS.watchers, /graft watchers history/);
  assert.match(HELP_TOPICS.watchers, /redacted/i);
  assert.match(HELP_TOPICS.watchers, /90 days/);
});

test("help('video') is present and teaches raw recording and its event log", async () => {
  const { HELP_TOPICS } = await import("../dist/code-api-help.js");
  assert.ok(HELP_TOPICS.video, "the video topic exists");
  assert.match(HELP_TOPICS.video, /events\.json/);
  assert.match(HELP_TOPICS.video, /record stop/);
  assert.match(HELP_TOPICS.video, /record terminal/);
});

// The watch path has one job: create the routine before spending a turn on the page. A targeted
// read is allowed only to discover a selector or endpoint the routine's check needs. Both the
// shared guidance and the external skill must say it, and both methods must be real runtime calls.
test("watch requests create the routine first, with one targeted read only for an unknown target", () => {
  const text = agentText();
  assert.match(
    text,
    /create the (?:routine|watcher) first when URL and condition are clear \(no page read\)/,
  );
  assert.match(text, /one fast check only for an unknown selector\/endpoint/);
  assert.match(text, /siteMapper\.watch\(/);
  assert.match(text, /browser\.changes\(/);
  assert.match(text, /never wait, poll or delete it/);
});
