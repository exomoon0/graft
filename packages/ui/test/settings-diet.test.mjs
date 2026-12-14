import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MANAGE_NAV, viewFromRoute } from "../dist/manage-nav.js";
import { NewTabHome } from "../dist/home-surface.js";
import { SiteSkillSection } from "../dist/management-sites.js";
import { agentTabPlacement, agentTabPlacementWrite } from "../dist/agent-tab-view.js";
import { ModelOptions } from "../dist/pi-model-options.js";

// The Manage diet: five top-level tabs including Watchers & Routines, providers isolated on
// their own tab, browser/privacy consolidated, and the site skill shown as readable text.

const store = new Map();
function stubBrowser(search = "", hash = "") {
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  globalThis.location = { search, hash };
}

function unstubBrowser() {
  delete globalThis.localStorage;
  delete globalThis.location;
}

const baseProps = {
  chats: [],
  modelCatalog: null,
  developmentFixture: false,
  catalogOpen: false,
  connectionLabel: "Connected",
  openChatIds: new Set(),
  catalogResults: [],
  managementSnapshot: null,
  managementLoading: false,
  managementError: "",
  managementSelectedChatId: "",
  theme: "dark",
  onManagementLoad() {},
  onManagementRefresh() {},
  onManagementSelectChat() {},
  onManagementOpenChat() {},
  onManagementAction() {},
  onTheme() {},
  onAsk() {},
  onNewChat() {},
  onOpenChat() {},
  onCatalog() {},
};

const modelAccounts = {
  state: {
    providers: [
      {
        id: "anthropic",
        name: "Anthropic",
        methods: [{ type: "api_key", label: "Anthropic API key", subscription: false }],
        connected: true,
        connection: { type: "api_key", stored: true },
      },
    ],
    models: [{ provider: "anthropic", id: "claude-test", name: "Claude Test" }],
  },
  flow: null,
  error: "",
  onShow() {},
  onHide() {},
  onStart() {},
  onAnswer() {},
  onCancel() {},
  onCloseFlow() {},
  onSignOut() {},
  onDefaultModel() {},
  onOpenUrl() {},
};

function manageAt(view, extra = {}) {
  stubBrowser(`?view=${view}`);
  try {
    return renderToStaticMarkup(createElement(NewTabHome, { ...baseProps, ...extra }));
  } finally {
    unstubBrowser();
  }
}

function manageAtHash(hash, extra = {}) {
  stubBrowser("", hash);
  try {
    return renderToStaticMarkup(createElement(NewTabHome, { ...baseProps, ...extra }));
  } finally {
    unstubBrowser();
  }
}

test("Manage has exactly the five diet tabs, in order", () => {
  assert.deepEqual(
    MANAGE_NAV.map((item) => [item.view, item.label]),
    [
      ["providers", "Providers & API Keys"],
      ["browser", "Browser & Privacy"],
      ["sites", "Sites"],
      ["routines", "Watchers & Routines"],
      ["health", "Setup / Health"],
    ],
  );
});

test("old Automations links land on Watchers & Routines, other legacy links still land on Sites", () => {
  for (const route of [
    "automations",
    "routines",
    "watchers",
    "watches",
    "schedules",
    "snipers",
    "webhooks",
  ])
    assert.equal(viewFromRoute(route), "routines", route);
  assert.equal(viewFromRoute("routines"), "routines");
  for (const route of ["sessions", "blocked", "skills", "abilities", "learn"])
    assert.equal(viewFromRoute(route), "sites", route);
});

test("the Providers tab is isolated: models only, no browser or health settings", () => {
  const html = manageAt("providers", { modelAccounts });
  assert.match(html, /Providers &amp; API Keys/);
  assert.match(html, /Anthropic/);
  assert.match(html, /API keys/);
  assert.doesNotMatch(html, /Setup &amp; Chrome Readiness/);
  assert.doesNotMatch(html, /Agent tabs/);
  assert.doesNotMatch(html, /Hide Graft/);
});

test("Browser & Privacy: one Agent tabs menu, site customizations here, pruned toggles gone", () => {
  const html = manageAt("browser", {
    modelAccounts,
    privacy: {
      state: { privateNetwork: false, ports: [], neverSave: [] },
      onPrivateNetwork() {},
      onPorts() {},
      onNeverSaveRemove() {},
      onTabPlacement() {},
    },
  });
  assert.match(html, /Browser &amp; Privacy/);
  assert.match(html, /Agent tabs/);
  // The merged menu's three options, defaulting to background in this window.
  assert.match(html, /Background in this window/);
  assert.match(html, /Separate window/);
  assert.match(html, /In front/);
  assert.match(html, /Site customizations/);
  // Footers and row details are one short line each now, not walls of text.
  assert.match(html, /Read-only can&#x27;t click, type or submit\. Guard asks first\./);
  assert.doesNotMatch(html, /Read-only is enforced/);
  assert.match(html, /Reasoning shown between steps\./);
  assert.doesNotMatch(html, /Graft&#x27;s reasoning sits between its tool calls/);
  assert.match(html, /Background tabs never take over yours\./);
  // The Handle-with-Graft pill surface is removed, so no row for it here.
  assert.doesNotMatch(html, /Handle with Graft/);
  assert.match(html, /Privacy/);
  // The two old tab switches and the pruned toggles are gone (CLI/OS still cover them).
  assert.doesNotMatch(html, /Open background tabs in a separate window/);
  assert.doesNotMatch(html, /Work in front/);
  assert.doesNotMatch(html, /Hide Graft&#x27;s cursor/);
  assert.doesNotMatch(html, /Reduce motion/);
  assert.doesNotMatch(html, /Sounds/);
  assert.doesNotMatch(html, /Human-like mouse and typing/);
  assert.doesNotMatch(html, /Let other agents see my open tabs/);
  // No provider sign-in surface and no pruned toggles on this tab.
  assert.doesNotMatch(html, /Sign in with an account/);
  assert.doesNotMatch(html, /Record agent tabs/);
  assert.doesNotMatch(html, /Show again/);
});

test("agent tab placement maps every legacy pair, defaulting to background in this window", () => {
  assert.equal(agentTabPlacement(false, undefined), "background");
  assert.equal(agentTabPlacement(false, "current-window-group"), "background");
  assert.equal(agentTabPlacement(false, "background-window"), "separate");
  assert.equal(agentTabPlacement(true, undefined), "front");
  assert.equal(agentTabPlacement(true, "current-window-group"), "front");
  assert.equal(agentTabPlacement(true, "background-window"), "front");
  assert.deepEqual(agentTabPlacementWrite("front"), { inFront: true });
  assert.deepEqual(agentTabPlacementWrite("separate"), {
    inFront: false,
    placement: "background-window",
  });
  assert.deepEqual(agentTabPlacementWrite("background"), {
    inFront: false,
    placement: "current-window-group",
  });
});

test("the picker pins the active model at the top, once, above the provider groups", () => {
  const html = renderToStaticMarkup(
    createElement(ModelOptions, {
      models: [
        { provider: "anthropic", id: "claude-old", name: "Claude Old" },
        { provider: "google", id: "gemini-current", name: "Gemini Current" },
        { provider: "google", id: "gemini-preview", name: "Gemini Preview" },
      ],
      query: "",
      selectedKey: JSON.stringify(["google", "gemini-current"]),
      onQuery() {},
      onSelect() {},
    }),
  );
  assert.equal(
    html.match(/data-model-id="gemini-current"/g).length,
    1,
    "the active model appears once",
  );
  assert.ok(
    html.indexOf('data-model-id="gemini-current"') < html.indexOf('data-model-id="claude-old"'),
    "the active model sits above the first provider group",
  );
  assert.match(html, /Current/);
});

test("a model with effort levels carries the submenu chevron only when levels can be picked", () => {
  const models = [
    { provider: "google", id: "gemini-x", name: "Gemini X", thinkingLevels: ["off", "medium"] },
    { provider: "google", id: "gemini-y", name: "Gemini Y", thinkingLevels: [] },
  ];
  const base = {
    models,
    query: "",
    selectedKey: JSON.stringify(["google", "gemini-y"]),
    onQuery() {},
    onSelect() {},
  };
  const plain = renderToStaticMarkup(createElement(ModelOptions, base));
  assert.doesNotMatch(plain, /pi-picker-option-chevron/, "no chevron without a level pick");
  const cascading = renderToStaticMarkup(
    createElement(ModelOptions, { ...base, onSelectThinking() {} }),
  );
  assert.match(cascading, /pi-picker-option-chevron/, "the level-capable model carries one");
  assert.match(cascading, /aria-haspopup="listbox"/);
  assert.doesNotMatch(cascading, /data-level=/, "the submenu itself opens on hover/focus");
});

test("Setup / Health hosts readiness and the helper, not provider keys", () => {
  const html = manageAt("health", { modelAccounts });
  assert.match(html, /Setup \/ Health/);
  assert.match(html, /Setup &amp; Chrome Readiness/);
  assert.match(html, /Helper app/);
  // Advanced moved here: one Developer mode, human-like input, other agents; no slash duplicate,
  // no Command line card, and site customizations left for Browser & Privacy.
  assert.match(html, /Developer mode/);
  assert.match(html, /Human-like mouse and typing/);
  assert.match(html, /Let other agents see my open tabs/);
  assert.match(html, /hideAgentCursor=true/);
  assert.doesNotMatch(html, /Enable Pi slash commands/);
  assert.doesNotMatch(html, /Run a skill/);
  assert.doesNotMatch(html, /Site customizations/);
  assert.doesNotMatch(html, /Sign in with an account/);
});

test("the Watchers & Routines nav entry selects the routines panel", () => {
  const html = manageAt("routines", { modelAccounts });
  assert.match(html, /id="manage-routines-link"/);
  assert.match(html, /aria-current="page"[^>]*>Watchers &amp; Routines</);
  assert.match(html, /data-view="routines"/);
  assert.match(html, /Watchers &amp; Routines/);
  assert.match(html, /aria-label="Search automations"/);
  assert.match(html, /Automations run a task on a schedule/);
});

test("the legacy #routines hash lands on the routines panel, not Sites", () => {
  assert.equal(viewFromRoute("routines"), "routines");
  const html = manageAtHash("#routines", { modelAccounts });
  assert.match(html, /data-view="routines"/);
  assert.match(html, /id="manage-routines-link"/);
  assert.match(html, /aria-label="Search automations"/);
  assert.doesNotMatch(html, /data-view="sites"/);
});

test("site skill text renders as readable text, with an honest empty state", () => {
  const saved = renderToStaticMarkup(
    createElement(SiteSkillSection, {
      skillText: "# accounts.google.com\n\nUse the sign-in form; never ask for the password.\n",
    }),
  );
  assert.match(saved, /class="site-skill-text"/);
  assert.match(saved, /accounts\.google\.com/);
  assert.match(saved, /never ask for the password/);

  for (const empty of [undefined, "", "   "]) {
    const html = renderToStaticMarkup(createElement(SiteSkillSection, { skillText: empty }));
    assert.match(html, /No saved skill text for this site yet/);
    assert.doesNotMatch(html, /site-skill-text/);
  }
});
