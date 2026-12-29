// Built-in abilities: listed on their sites, replaced by a stored one of the same name, and the
// code written for each call parses, carries the inputs as data and says what it applied.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const home = await mkdtemp(join(tmpdir(), "builtin-abilities-"));
process.env.SITE_TO_API_HOME = home;
const { builtinAbilities, builtinSites, listAbilities, saveAbility, abilityPlan } =
  await import("../dist/index.js");

const parses = (code) => new Function(`return (${code});`);

test("Gemini and X have their built-in abilities; chatbots have no ask built-in", async () => {
  assert.deepEqual(await listAbilities("chatgpt.com"), []);
  const gemini = builtinAbilities("https://gemini.google.com/app").map((ability) => ability.name);
  assert.deepEqual(gemini.sort(), ["ask_about_video", "edit_image", "make_image"]);
  assert.deepEqual(
    builtinAbilities("twitter.com")
      .map((ability) => ability.name)
      .sort(),
    ["research", "thread"],
  );
  assert.ok(!builtinSites().includes("perplexity.ai"));
  assert.deepEqual(builtinAbilities("shop.example"), []);
  for (const ability of builtinAbilities("x.com")) assert.equal(ability.createdBy, "builtin");
});

test("every built-in's code parses, with the inputs as data", async () => {
  const cases = [
    ["gemini.google.com", "make_image", { prompt: "a fox", aspectRatio: "16:9" }],
    ["gemini.google.com", "edit_image", { prompt: "make it blue", images: ["media/a.png"] }],
    ["gemini.google.com", "ask_about_video", { url: "https://youtu.be/dQw4w9WgXcQ" }],
    ["x.com", "thread", { url: "https://twitter.com/user/status/123" }],
    ["x.com", "research", { topic: "new phones", budget: 5, since: "2026-10-01" }],
  ];
  for (const [site, name, inputs] of cases) {
    const plan = await abilityPlan(site, name, inputs);
    assert.equal(plan.local, true, `${site} ${name} runs in the cell`);
    assert.equal(plan.opensOwnTab, true);
    assert.doesNotThrow(() => parses(plan.code), `${site} ${name} parses`);
  }
  const image = await abilityPlan("gemini.google.com", "make_image", { prompt: 'say "hi"' });
  assert.match(image.code, /say \\"hi\\"/);
});

test("bad inputs fail before any tab opens", async () => {
  await assert.rejects(abilityPlan("gemini.google.com", "make_image", {}), /INVALID_INPUT/);
  await assert.rejects(abilityPlan("gemini.google.com", "edit_image", { prompt: "x" }), /images/);
  await assert.rejects(abilityPlan("x.com", "thread", { url: "https://x.com/home" }), /post link/);
});

test("a stored ability of the same name replaces the built-in one", async () => {
  const now = new Date().toISOString();
  await saveAbility({
    name: "make_image",
    site: "gemini.google.com",
    kind: "read",
    description: "my own",
    inputs: { prompt: { type: "string" } },
    ways: [{ kind: "script", runtime: "node", code: "return { text: inputs.prompt };" }],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "user",
    createdAt: now,
    updatedAt: now,
  });
  const listed = (await listAbilities("gemini.google.com")).filter(
    (ability) => ability.name === "make_image",
  );
  assert.equal(listed.length, 1);
  assert.equal(listed[0].description, "my own");
  assert.equal(
    (await abilityPlan("gemini.google.com", "make_image", { prompt: "x" })).local,
    false,
  );
  await rm(home, { recursive: true, force: true });
});

test("site clients and site pages are built-in abilities in the same registry", async () => {
  const { PLAYBOOKS } = await import("../dist/index.js");
  assert.equal(PLAYBOOKS.length, 17);
  assert.deepEqual(
    builtinAbilities("docs.google.com")
      .map((a) => a.name)
      .sort(),
    ["apply_diffs", "open", "read_doc", "read_sheet"],
  );
  assert.equal(
    builtinAbilities("docs.google.com").find((a) => a.name === "apply_diffs").kind,
    "write",
  );
  assert.deepEqual(
    builtinAbilities("mail.google.com")
      .map((a) => a.name)
      .sort(),
    ["open", "unread"],
  );
  assert.deepEqual(
    builtinAbilities("www.notion.so")
      .map((a) => a.name)
      .sort(),
    ["open", "read_page", "search"],
  );
  const jira = builtinAbilities("acme.atlassian.net");
  assert.deepEqual(
    jira.map((a) => a.name),
    ["open"],
  );
  assert.equal(jira[0].site, "acme.atlassian.net");
  const cases = [
    ["mail.google.com", "unread", { label: "work" }],
    [
      "docs.google.com",
      "read_doc",
      { doc: "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit" },
    ],
    [
      "docs.google.com",
      "apply_diffs",
      { doc: "1AbCdEfGhIjKlMnOp", diffs: [{ find: 'a "b"', replace: "`c`" }] },
    ],
    ["docs.google.com", "read_sheet", { sheet: "1AbCdEfGhIjKlMnOp", tab: "Q4", range: "A1:B9" }],
    ["accounts.google.com", "accounts", {}],
    ["contacts.google.com", "search", { query: "ana" }],
    ["youtube.com", "captions", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", lang: "en" }],
    ["slack.com", "api", { method: "search.messages", params: { query: "x" } }],
    ["notion.so", "search", { query: "plan" }],
    [
      "notion.so",
      "read_page",
      { page: "https://www.notion.so/My-Page-0123456789abcdef0123456789abcdef" },
    ],
    ["linkedin.com", "profile", { profile: "https://www.linkedin.com/in/someone/" }],
    ["github.com", "open", { to: "pull_files", params: { owner: "a", repo: "b", number: 7 } }],
    ["acme.atlassian.net", "open", { to: "jira_issue", params: { key: "AB-1" } }],
  ];
  for (const [site, name, inputs] of cases) {
    const plan = await abilityPlan(site, name, inputs);
    assert.equal(plan.local, true, `${site} ${name} runs in the cell`);
    assert.doesNotThrow(() => parses(plan.code), `${site} ${name} parses`);
  }
  assert.match(
    (
      await abilityPlan("github.com", "open", {
        to: "pull_files",
        params: { owner: "a", repo: "b", number: 7 },
      })
    ).code,
    /github\.com\/a\/b\/pull\/7\/files/,
  );
  assert.match(
    (await abilityPlan("acme.atlassian.net", "open", { to: "jira_issue", params: { key: "AB-1" } }))
      .code,
    /https:\/\/acme\.atlassian\.net\/browse\/AB-1/,
  );
  await assert.rejects(
    abilityPlan("slack.com", "api", { method: "chat.postMessage" }),
    /read methods/,
  );
  await assert.rejects(
    abilityPlan("github.com", "open", { to: "repo", params: {} }),
    /owner, repo/,
  );
});

test("site pages fill their addresses, and ids come from links", async () => {
  const { playbookBrief, playbookUrl, googleFileId, notionPageId, youtubeId } =
    await import("../dist/index.js");
  assert.equal(
    playbookUrl("https://mail.google.com/mail/u/{account}/?view=cm&fs=1&to={to}&su={subject}", "", {
      to: "a@b.c",
    }),
    "https://mail.google.com/mail/u/0/?view=cm&fs=1&to=a%40b.c",
  );
  assert.match(playbookBrief("github.com"), /pages \(site\.run\("open"/);
  assert.match(playbookBrief("github.com"), /shortcuts: \/ search/);
  assert.equal(playbookBrief("shop.example"), "");
  assert.equal(
    googleFileId("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit#gid=0"),
    "1AbCdEfGhIjKlMnOp",
  );
  assert.equal(youtubeId("https://youtu.be/dQw4w9WgXcQ?t=3"), "dQw4w9WgXcQ");
  assert.equal(
    notionPageId("0123456789abcdef0123456789abcdef"),
    "01234567-89ab-cdef-0123-456789abcdef",
  );
});

function fakeXPage(url, { networkEntries = [], bodies = {}, articles = [] } = {}) {
  let currentUrl = url;
  const calls = { waitFor: 0, evaluate: 0, closed: 0, waits: 0 };
  const page = {
    calls,
    async url() {
      return currentUrl;
    },
    async close() {
      calls.closed += 1;
    },
    async waitForTimeout() {
      calls.waits += 1;
    },
    async goto(next) {
      currentUrl = next;
    },
    async evaluate(fn) {
      calls.evaluate += 1;
      const document = {
        querySelectorAll(selector) {
          if (String(selector).includes("article")) return articles;
          return [];
        },
      };
      const context = vm.createContext({
        document,
        window: { innerHeight: 800, scrollBy() {} },
        location: { href: currentUrl },
        URL,
      });
      return vm.runInContext(`(${fn.toString()})()`, context);
    },
    network: {
      async list(options) {
        const match = typeof options === "string" ? options : options?.match;
        return networkEntries
          .filter((entry) => !match || entry.url.includes(match))
          .map((entry) => ({
            id: entry.id,
            url: entry.url,
            state: entry.done === false ? "pending" : "done",
          }));
      },
      async body(id) {
        return bodies[id];
      },
      async waitFor() {
        calls.waitFor += 1;
        return null;
      },
    },
  };
  return page;
}

function fakeArticle(href, text) {
  const time = { getAttribute: (name) => (name === "datetime" ? "2026-12-16T00:00:00Z" : null) };
  const anchor = { href, querySelector: (selector) => (selector === "time" ? time : null) };
  return {
    querySelectorAll: (selector) => (String(selector).includes("/status/") ? [anchor] : []),
    querySelector: (selector) =>
      String(selector).includes("tweetText")
        ? { innerText: text }
        : selector === "time"
          ? time
          : null,
  };
}

test("X thread ability reads TweetDetail responses, reuses a matching tab and closes its own", async () => {
  const tweet = {
    __typename: "Tweet",
    rest_id: "213",
    core: { user_results: { result: { core: { screen_name: "maazinsf", name: "Maaz" } } } },
    legacy: {
      full_text: "Conversation tree post",
      created_at: "Wed Dec 16 00:00:00 +0000 2026",
      favorite_count: 1,
      retweet_count: 0,
      reply_count: 0,
      quote_count: 0,
    },
  };
  const response = {
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          {
            type: "TimelineAddEntries",
            entries: [
              {
                content: {
                  itemContent: { tweet_results: { result: tweet } },
                },
              },
            ],
          },
        ],
      },
    },
  };
  const statusUrl = "https://x.com/maazinsf/status/213";
  const caller = fakeXPage(statusUrl, {
    networkEntries: [
      {
        id: "e1",
        url: "https://x.com/i/api/graphql/DrWS8jRKzpxEpoUlbfPw/TweetDetail?vars=1",
      },
    ],
    // Body wrapper shape (a non-truncated text body) is parsed too.
    bodies: { e1: { text: JSON.stringify(response) } },
  });
  const opened = [];
  const browser = {
    async openTab(url) {
      opened.push(url);
      return fakeXPage(url);
    },
  };
  const plan = await abilityPlan("x.com", "thread", { url: statusUrl, max: 1 });
  const run = new Function("browser", `return (${plan.code});`)(browser);
  const result = await run(caller);
  assert.equal(result.via, "responses");
  assert.equal(result.count, 1);
  assert.equal(result.posts[0].id, "213");
  assert.equal(result.posts[0].text, "Conversation tree post");
  assert.equal(result.posts[0].author, "maazinsf");
  assert.deepEqual(opened, [], "the matching caller tab is reused");
  assert.equal(caller.calls.waitFor, 0, "an already-finished response needs no waitFor");
  assert.equal(caller.calls.closed, 0, "the caller's tab is not closed");

  const home = fakeXPage("https://x.com/home");
  const own = fakeXPage(statusUrl, {
    articles: [fakeArticle("https://x.com/ada/status/123/photo/1?s=20", "Fallback post")],
  });
  const openedFallback = [];
  const browserFallback = {
    async openTab(url) {
      openedFallback.push(url);
      return own;
    },
  };
  const runFallback = new Function("browser", `return (${plan.code});`)(browserFallback);
  const fallback = await runFallback(home);
  assert.deepEqual(openedFallback, [statusUrl]);
  assert.equal(fallback.via, "page");
  assert.equal(fallback.count, 1);
  assert.equal(fallback.posts[0].id, "123");
  assert.equal(fallback.posts[0].author, "ada");
  assert.equal(fallback.posts[0].url, "https://x.com/ada/status/123");
  assert.equal(own.calls.closed, 1, "the tab this ability opened is closed");
  assert.equal(home.calls.closed, 0, "the caller's tab stays open");
});

test("a demonstration-style named function saves as a read ability and runs with its inputs", async () => {
  const now = new Date().toISOString();
  await saveAbility({
    name: "demo_catalog",
    site: "fixture.local",
    kind: "read",
    description: "recorded demonstration",
    inputs: {
      type: "object",
      properties: { q: { type: "string", example: "Alpha" } },
      required: ["q"],
      additionalProperties: false,
    },
    ways: [
      {
        kind: "script",
        runtime: "page",
        code: "async function runFixtureDemo(inputs) { return String(inputs.q); }",
      },
    ],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "user",
    createdAt: now,
    updatedAt: now,
  });
  const plan = await abilityPlan("fixture.local", "demo_catalog", { q: "Beta" });
  assert.equal(plan.local, true, "a page-script read runs in the cell");
  const fn = new Function(`return (${plan.code});`)();
  assert.equal(await fn({}, {}, { q: "Beta" }), "Beta");
  assert.equal(await fn({}, {}, { q: "Gamma" }), "Gamma");
});

test("G14: shadow warning, offline schema check, and resetBuiltinOverride", async () => {
  const shadowHome = await mkdtemp(join(tmpdir(), "builtin-shadow-"));
  const prevHome = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = shadowHome;
  try {
    const { checkSiteAbilities, resetBuiltinOverride, validateAbilitySchema, hasBuiltinAbility } =
      await import("../dist/index.js");
    assert.equal(hasBuiltinAbility("gemini.google.com", "make_image"), true);
    assert.equal(hasBuiltinAbility("gemini.google.com", "nonexistent"), false);

    const now = new Date().toISOString();
    const saved = await saveAbility({
      name: "make_image",
      site: "gemini.google.com",
      kind: "read",
      description: "custom override",
      inputs: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
      ways: [{ kind: "script", runtime: "node", code: "return { text: inputs.prompt };" }],
      options: {},
      stats: { runs: 0, failures: 0 },
      createdBy: "user",
      createdAt: now,
      updatedAt: now,
    });
    assert.ok(saved.warnings.some((w) => /shadows built-in/i.test(w)));

    const reports = await checkSiteAbilities("gemini.google.com");
    assert.equal(reports.length, 1);
    assert.equal(reports[0].invalid.length, 0);
    assert.equal(reports[0].shadows.length, 1);
    assert.equal(reports[0].shadows[0].name, "make_image");

    const badErrors = validateAbilitySchema({
      name: "bad!",
      site: "",
      kind: "invalid",
      inputs: { properties: {}, required: ["missing"] },
      ways: [],
      options: {},
      stats: { runs: 0, failures: 0 },
      createdBy: "user",
      createdAt: now,
      updatedAt: now,
    });
    assert.ok(badErrors.length >= 4);

    const notBuiltin = await resetBuiltinOverride("gemini.google.com", "nope");
    assert.equal(notBuiltin.isBuiltin, false);

    const reset = await resetBuiltinOverride("gemini.google.com", "make_image");
    assert.equal(reset.reset, true);
    assert.equal(reset.hadOverride, true);

    const after = await checkSiteAbilities("gemini.google.com");
    assert.equal(after[0].shadows.length, 0);
  } finally {
    if (prevHome === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = prevHome;
    await rm(shadowHome, { recursive: true, force: true });
  }
});
