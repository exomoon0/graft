import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatNavigation } from "../dist/chat-navigation.js";
import { NewTabHome } from "../dist/home-surface.js";

test("a chat page has no chat list: home and new chat, no title bar", () => {
  const html = renderToStaticMarkup(createElement(ChatNavigation, { onNewChat() {} }));
  assert.match(html, /id="chat-home"/);
  assert.match(html, /aria-label="New Chat"/);
  assert.doesNotMatch(html, /sidebar-toggle|Open Chat list/);
  assert.doesNotMatch(html, /<header|Connected|Graft/);
});

const homeProps = {
  chats: [],
  modelCatalog: null,
  developmentFixture: false,
  catalogOpen: false,
  openChatIds: new Set(),
  catalogResults: [],
  managementSnapshot: null,
  onManagementLoad() {},
};

test("Manage is one sidebar and a page: no landing, no top bar, no composer", () => {
  globalThis.localStorage = { getItem: () => null };
  globalThis.location = { search: "", hash: "" };
  const html = renderToStaticMarkup(createElement(NewTabHome, homeProps));
  assert.match(html, /class="manage-sidebar"/);
  assert.doesNotMatch(html, /home-top-bar|home-core|placeholder="Ask Graft to do anything"/);
  for (const page of [
    "Providers &amp; API Keys",
    "Browser &amp; Privacy",
    "Sites",
    "Setup / Health",
  ])
    assert.match(html, new RegExp(`>${page}</button>`));
  assert.doesNotMatch(html, />Automations<\/button>|>My Details<\/button>|>Advanced<\/button>/);
  assert.match(html, /aria-current="page"[^>]*>Sites</);
  delete globalThis.localStorage;
  delete globalThis.location;
});
