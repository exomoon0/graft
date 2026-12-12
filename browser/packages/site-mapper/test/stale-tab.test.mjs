// A stored ability tab can outlive the tab it points at: the engine's cached tab list still
// answers the dead tab's last URL, so an origin check on the handle alone reuses it forever and
// every step then fails TARGET_LOST. The stored tab must be checked against the live tab list.
import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { siteTabCode } from "../dist/runtime/site-tab.js";

const HOME = "https://example.com/search";
const ORIGIN = "https://example.com";

function fakePage(tabId, incarnation, url) {
  return {
    target: { tabId, tabIncarnation: incarnation, clientInstanceId: "c1", browserRunId: "r1" },
    // Mirrors the engine page handle: url() reads the cached last URL, live or dead.
    url: async () => url,
    close: async () => {},
  };
}

function fakeBrowser() {
  const pages = new Map();
  const live = [];
  const opens = [];
  const browser = {
    tabs: async () => live,
    tab: async (id) => {
      const page = pages.get(id);
      if (!page) throw new Error("TARGET_LOST: tab " + id + " is not open");
      return page;
    },
    attachTab: async (target) => {
      const page = fakePage(
        target.tabId,
        target.tabIncarnation,
        live.find((t) => t.target === target)?.url ?? HOME,
      );
      pages.set(target.tabId, page);
      return page;
    },
    openTab: async (url) => {
      const page = fakePage(7, "incarnation-fresh", url);
      pages.set(7, page);
      live.push({ target: page.target, url, active: false });
      opens.push(page);
      return page;
    },
  };
  return { browser, pages, live, opens };
}

async function runCell(browser, shared, code) {
  const context = vm.createContext({ browser, globalThis: shared, URL, JSON, console });
  return vm.runInContext(
    "(async () => {\n" +
      code +
      "\nreturn { id: __tab.target.tabId, incarnation: __tab.target.tabIncarnation };\n})()",
    context,
  );
}

test("a stored tab that is no longer open is evicted and replaced, not reused forever", async () => {
  const { browser, pages, live, opens } = fakeBrowser();
  const dead = fakePage(99, "incarnation-dead", "https://example.com/search?q=old");
  pages.set(99, dead);
  const shared = { __abilityTabs: { [ORIGIN]: dead } };

  const first = await runCell(browser, shared, siteTabCode(HOME));
  assert.equal(first.id, 7, "the dead stored tab is not reused");
  assert.equal(first.incarnation, "incarnation-fresh");
  assert.equal(
    shared.__abilityTabs[ORIGIN].target.tabId,
    7,
    "the store now points at the fresh tab",
  );

  const second = await runCell(browser, shared, siteTabCode(HOME));
  assert.equal(second.id, 7, "the fresh tab is reused");
  assert.equal(opens.length, 1, "no second tab was opened");
  assert.equal(live.length, 1);
});

test("a stored tab that is still open is reused", async () => {
  const { browser, pages, live, opens } = fakeBrowser();
  const own = fakePage(5, "incarnation-live", "https://example.com/search?q=old");
  pages.set(5, own);
  live.push({ target: own.target, url: "https://example.com/search?q=old", active: false });
  const shared = { __abilityTabs: { [ORIGIN]: own } };

  const result = await runCell(browser, shared, siteTabCode(HOME));
  assert.equal(result.id, 5);
  assert.equal(result.incarnation, "incarnation-live");
  assert.equal(opens.length, 0, "no new tab was opened");
});

test("a reused tab id with a new incarnation is not the stored tab", async () => {
  const { browser, pages, live, opens } = fakeBrowser();
  const dead = fakePage(9, "incarnation-old", "https://example.com/search?q=old");
  pages.set(9, dead);
  const current = {
    tabId: 9,
    tabIncarnation: "incarnation-new",
    clientInstanceId: "c1",
    browserRunId: "r1",
  };
  live.push({ target: current, url: "https://example.com/search?q=new", active: true });
  const shared = { __abilityTabs: { [ORIGIN]: dead } };

  const result = await runCell(browser, shared, siteTabCode(HOME));
  assert.equal(result.id, 9);
  assert.equal(
    result.incarnation,
    "incarnation-new",
    "the live tab is attached, the dead handle is dropped",
  );
  assert.equal(shared.__abilityTabs[ORIGIN].target.tabIncarnation, "incarnation-new");
  assert.equal(opens.length, 0);
});

test("a caller tab that is no longer open falls through instead of failing the run", async () => {
  const { browser, pages, opens } = fakeBrowser();
  const dead = fakePage(99, "incarnation-dead", "https://example.com/search?q=old");
  pages.set(99, dead);
  const shared = {};

  const result = await runCell(browser, shared, siteTabCode(HOME, 99));
  assert.equal(result.id, 7, "a fresh tab replaces the dead caller tab");
  assert.equal(opens.length, 1);
});
