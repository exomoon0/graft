// Local ads/tracking filter engine: standard network/exception/cosmetic/redirect rules, the local
// cache, DNR rule translation, and blocked-request telemetry. No Chrome process is required.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_FILTER_LIST } from "../dist/adblock-defaults.js";
import {
  adBlockDnrRules,
  cosmeticCssForPage,
  cosmeticScriptSource,
  cosmeticSelectorsForPage,
  emptyFilterSet,
  parseFilterList,
  REDIRECT_RESOURCES,
  shouldBlockRequest,
} from "../dist/adblock-filter.js";
import {
  AD_BLOCK_CACHE_KEY,
  adBlockFilterSource,
  loadAdBlockFilter,
  resetAdBlockFilterMemoForTest,
} from "../dist/adblock-store.js";
import {
  adBlockTelemetrySnapshot,
  completeAdBlockRun,
  handleAdBlockNetworkEvent,
  noteAdBlockRun,
  releaseAdBlockTabs,
  resetAdBlockForTest,
  syncAdBlockTab,
} from "../dist/native-browser-adblock.js";
import { resetSiteHealth, siteHealthSnapshot } from "../dist/site-health.js";

const SAMPLE = `
! comment
[Filter List 2.0]
||ads.example^
||tracker.test^$third-party,script
@@||ads.example/allow.js$script
||ad.example/pixel$image,domain=news.example|~sub.news.example
@@||whitelisted.example^$document
||cdn.example/loader.js$script,redirect=noopjs
||cdn.example/tag.js$to=news.example
##.ad-box
news.example##.promo
~news.example##.all-ads
news.example#@#.all-ads
##bad{selector
||unknown.example^$madeupoption
`;

function filter() {
  return parseFilterList(SAMPLE);
}

test("standard filter syntax parses network, exception, redirect and cosmetic rules", () => {
  const parsed = filter();
  const lines = parsed.network.map((rule) => rule.line);
  assert.ok(lines.includes("||ads.example^"));
  assert.ok(lines.includes("@@||ads.example/allow.js$script"));
  assert.ok(lines.includes("||ad.example/pixel$image,domain=news.example|~sub.news.example"));
  assert.ok(lines.includes("||cdn.example/loader.js$script,redirect=noopjs"));
  assert.equal(
    lines.some((line) => line.includes("madeupoption")),
    false,
  );
  assert.equal(
    parsed.cosmetic.some((rule) => rule.selector === "bad{selector"),
    false,
    "unsafe cosmetic selectors are skipped",
  );
  const promo = parsed.cosmetic.find((rule) => rule.selector === ".promo");
  assert.deepEqual(promo?.domains, ["news.example"]);
  assert.ok(parsed.cosmetic.some((rule) => rule.exception && rule.selector === ".all-ads"));
});

test("network rules block by domain, path, type, party and domain option; exceptions win", () => {
  const parsed = filter();
  assert.equal(
    shouldBlockRequest("https://ads.example/banner.js", "https://site.example/", parsed).blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://sub.ads.example/banner.js", "https://site.example/", parsed)
      .blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://site.example/page", "https://site.example/", parsed).blocked,
    false,
  );
  assert.equal(
    shouldBlockRequest("https://ads.example/allow.js", "https://site.example/", parsed, "script")
      .reason,
    "exception",
  );
  assert.equal(
    shouldBlockRequest("https://tracker.test/t.js", "https://site.example/", parsed, "script")
      .blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://tracker.test/t.js", "https://site.example/", parsed, "image")
      .blocked,
    false,
  );
  assert.equal(
    shouldBlockRequest("https://tracker.test/t.js", "https://tracker.test/", parsed, "script")
      .blocked,
    false,
    "third-party rule does not block first-party requests",
  );
  assert.equal(
    shouldBlockRequest("https://ad.example/pixel", "https://www.news.example/", parsed, "image")
      .blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://ad.example/pixel", "https://sub.news.example/", parsed, "image")
      .blocked,
    false,
  );
  assert.equal(
    shouldBlockRequest("https://ads.example/banner.js", "https://whitelisted.example/story", parsed)
      .reason,
    "page-exception",
  );
  const redirect = shouldBlockRequest(
    "https://cdn.example/loader.js",
    "https://site.example/",
    parsed,
    "script",
  );
  assert.equal(redirect.blocked, true);
  assert.equal(redirect.redirect, "/adblock/noop.js");
});

test("cosmetic rules hide elements by domain and respect cosmetic exceptions", () => {
  const parsed = filter();
  const news = cosmeticSelectorsForPage("https://news.example/story", parsed);
  assert.ok(news.includes(".ad-box") && news.includes(".promo"));
  assert.equal(news.includes(".all-ads"), false);
  const other = cosmeticSelectorsForPage("https://other.example/story", parsed);
  assert.ok(other.includes(".ad-box") && other.includes(".all-ads"));
  assert.equal(other.includes(".promo"), false);
  assert.match(
    cosmeticCssForPage("https://news.example/story", parsed),
    /\.promo \{ display: none !important; \}/,
  );
  assert.match(cosmeticScriptSource(parsed), /graft-adblock-cosmetic/);
});

test("DNR rules translate exceptions, options and local redirects with correct priorities", () => {
  const rules = adBlockDnrRules(filter(), [42]);
  assert.ok(rules.every((rule) => rule.condition.tabIds?.[0] === 42));
  const exception = rules.find((rule) => rule.action.type === "allow");
  assert.ok(exception && exception.priority === 100);
  const thirdParty = rules.find(
    (rule) =>
      rule.condition.urlFilter === "||tracker.test^" && rule.condition.domainType === "thirdParty",
  );
  assert.ok(thirdParty);
  assert.deepEqual(thirdParty.condition.resourceTypes, ["script"]);
  const domainRule = rules.find((rule) => rule.condition.urlFilter === "||ad.example/pixel");
  assert.deepEqual(domainRule?.condition.initiatorDomains, ["news.example"]);
  assert.deepEqual(domainRule?.condition.excludedInitiatorDomains, ["sub.news.example"]);
  assert.deepEqual(domainRule?.condition.resourceTypes, ["image"]);
  const destinationRule = rules.find((rule) => rule.condition.urlFilter === "||cdn.example/tag.js");
  assert.deepEqual(destinationRule?.condition.requestDomains, ["news.example"]);
  const redirect = rules.find((rule) => rule.action.type === "redirect");
  assert.equal(redirect?.action.redirect?.extensionPath, "/adblock/noop.js");
  assert.equal(Object.keys(REDIRECT_RESOURCES).length > 0, true);
});

test("the bundled list blocks common ad/tracking requests and includes cosmetic and redirect rules", () => {
  const parsed = parseFilterList(DEFAULT_FILTER_LIST);
  assert.ok(parsed.network.length > 50);
  assert.ok(parsed.cosmetic.length > 0);
  assert.equal(
    shouldBlockRequest("https://doubleclick.net/ad.js", "https://shop.example/", parsed).blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://google-analytics.com/analytics.js", "https://shop.example/", parsed)
      .blocked,
    true,
  );
  const rules = adBlockDnrRules(parsed, [9]);
  assert.ok(rules.some((rule) => rule.action.type === "redirect"));
  assert.ok(rules.some((rule) => rule.action.type === "block"));
});

test("an empty or malformed filter fails open and allows every request", () => {
  const broken = parseFilterList("! only a comment\n##bad{selector\n||x.example^$unknownoption");
  assert.deepEqual(broken.network, []);
  assert.deepEqual(broken.cosmetic, []);
  assert.equal(
    shouldBlockRequest("https://doubleclick.net/ad.js", "https://shop.example/", broken).blocked,
    false,
  );
  assert.equal(
    shouldBlockRequest("https://doubleclick.net/ad.js", "https://shop.example/", emptyFilterSet())
      .blocked,
    false,
  );
});

function fakeStorage(initial = {}, options = {}) {
  const values = new Map(Object.entries(initial));
  const storage = {
    values,
    get: async (key) => {
      if (options.failGet) throw new Error("storage unavailable");
      const names = Array.isArray(key) ? key : [key];
      return Object.fromEntries(names.map((name) => [name, structuredClone(values.get(name))]));
    },
    set: async (items) => {
      if (options.failSet) throw new Error("storage unavailable");
      for (const [key, value] of Object.entries(items)) values.set(key, structuredClone(value));
    },
  };
  return storage;
}

test("the filter list is cached locally on first enabled use and reused afterwards", async () => {
  resetAdBlockFilterMemoForTest();
  const storage = fakeStorage();
  globalThis.chrome = { storage: { local: storage } };
  const first = await loadAdBlockFilter();
  assert.equal(adBlockFilterSource(), "bundled");
  assert.ok(first.network.length > 50);
  const cached = storage.values.get(AD_BLOCK_CACHE_KEY);
  assert.ok(cached?.text?.includes("doubleclick.net"));

  resetAdBlockFilterMemoForTest();
  storage.values.set(AD_BLOCK_CACHE_KEY, {
    version: 1,
    text: "||custom.example^",
    savedAt: 1,
  });
  const second = await loadAdBlockFilter();
  assert.equal(adBlockFilterSource(), "cache");
  assert.equal(
    shouldBlockRequest("https://custom.example/ad.js", "https://site.example/", second).blocked,
    true,
  );
  assert.equal(
    shouldBlockRequest("https://doubleclick.net/ad.js", "https://site.example/", second).blocked,
    false,
  );

  // A corrupt cache falls back to the bundled list and rewrites the cache.
  resetAdBlockFilterMemoForTest();
  storage.values.set(AD_BLOCK_CACHE_KEY, { version: 1, text: "##bad{selector", savedAt: 2 });
  const third = await loadAdBlockFilter();
  assert.equal(adBlockFilterSource(), "bundled");
  assert.ok(third.network.length > 50);

  // Storage failures still let the bundled list load without throwing.
  resetAdBlockFilterMemoForTest();
  globalThis.chrome = { storage: { local: fakeStorage({}, { failGet: true, failSet: true }) } };
  const fourth = await loadAdBlockFilter();
  assert.ok(fourth.network.length > 50);
  resetAdBlockFilterMemoForTest();
});

function fakeChromeForRuntime() {
  const storage = fakeStorage();
  const rules = new Map();
  const added = [];
  const removed = [];
  globalThis.chrome = {
    storage: { local: storage },
    declarativeNetRequest: {
      async getSessionRules() {
        return [...rules.values()];
      },
      async updateSessionRules({ addRules = [], removeRuleIds = [] }) {
        for (const id of removeRuleIds) {
          rules.delete(id);
          removed.push(id);
        }
        for (const rule of addRules) {
          assert.equal(typeof rule.id, "number");
          rules.set(rule.id, rule);
          added.push(rule);
        }
      },
    },
  };
  return { storage, rules, added, removed };
}

test("runtime installs tab-scoped DNR rules, honors opt-outs, and records blocked telemetry", async () => {
  await resetAdBlockForTest();
  resetAdBlockFilterMemoForTest();
  resetSiteHealth();
  const previous = globalThis.chrome;
  const env = process.env.GRAFT_AD_BLOCK;
  delete process.env.GRAFT_AD_BLOCK;
  try {
    const fake = fakeChromeForRuntime();
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1", override: true }), true);
    assert.ok(fake.rules.size > 0);
    assert.ok([...fake.rules.values()].every((rule) => rule.condition.tabIds?.[0] === 7));
    const countAfterFirst = fake.added.length;
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1", override: true }), true);
    assert.equal(
      fake.added.length,
      countAfterFirst,
      "re-syncing the same tab does not duplicate rules",
    );

    await noteAdBlockRun("chat-1", "cell-1", true);
    handleAdBlockNetworkEvent(7, "Network.requestWillBeSent", {
      requestId: "r1",
      documentURL: "https://shop.example/cart",
      type: "Script",
      request: { url: "https://doubleclick.net/ad.js" },
    });
    handleAdBlockNetworkEvent(7, "Network.loadingFailed", {
      requestId: "r1",
      errorText: "net::ERR_BLOCKED_BY_CLIENT",
      blockedReason: "inspector",
    });
    assert.deepEqual(completeAdBlockRun("cell-1"), { enabled: true, blocked: 1 });
    const telemetry = adBlockTelemetrySnapshot();
    assert.equal(telemetry.blocked, 1);
    assert.deepEqual(telemetry.sessions, [{ session: "chat-1", blocked: 1 }]);
    assert.deepEqual(telemetry.sites, [{ site: "shop.example", blockedCount: 1 }]);
    const shop = siteHealthSnapshot().find((row) => row.site === "shop.example");
    assert.equal(shop?.blockedCount, 1);

    // A local replacement request is counted on request start and not again if it later fails.
    await noteAdBlockRun("chat-1", "cell-2", true);
    handleAdBlockNetworkEvent(7, "Network.requestWillBeSent", {
      requestId: "r2",
      documentURL: "https://shop.example/",
      type: "Script",
      request: { url: "https://googletagservices.com/tag/js/gpt.js" },
    });
    handleAdBlockNetworkEvent(7, "Network.loadingFinished", { requestId: "r2" });
    assert.deepEqual(completeAdBlockRun("cell-2"), { enabled: true, blocked: 1 });

    // Settings opt-out turns blocking off and removes rules.
    fake.storage.values.set("graft-ad-block", false);
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1" }), false);
    assert.equal(fake.rules.size, 0);

    // Explicit per-run override still works, and env GRAFT_AD_BLOCK=0 wins over everything.
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1", override: true }), true);
    process.env.GRAFT_AD_BLOCK = "0";
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1", override: true }), false);
    delete process.env.GRAFT_AD_BLOCK;
    assert.equal(await syncAdBlockTab(7, { chatId: "chat-1", override: false }), false);

    assert.equal(await syncAdBlockTab(8, { chatId: "chat-1", override: true }), true);
    await releaseAdBlockTabs([8]);
    assert.equal(fake.rules.size, 0);

    await resetAdBlockForTest();
    resetSiteHealth();
    resetAdBlockFilterMemoForTest();
  } finally {
    if (env === undefined) delete process.env.GRAFT_AD_BLOCK;
    else process.env.GRAFT_AD_BLOCK = env;
    globalThis.chrome = previous;
  }
});
