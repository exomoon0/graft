import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerPanels } from "../dist/composer-panels.js";

test("a chat with no models shows the same card in the composer", () => {
  const html = renderToStaticMarkup(
    createElement(ComposerPanels, {
      connected: true,
      controls: {
        effectiveModel: null,
        availableModels: [],
        thinkingLevel: "",
        availableThinkingLevels: [],
        steeringQueue: [],
        followUpQueue: [],
      },
      attachments: [],
      onManageModels() {},
    }),
  );
  assert.match(html, /Connect an AI model to start/);
});

const model = {
  provider: "opencode-go",
  id: "deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  thinkingLevels: ["low"],
  defaultThinkingLevel: "low",
};
const controls = {
  effectiveModel: { provider: model.provider, id: model.id, name: model.name },
  availableModels: [model],
  thinkingLevel: "low",
  availableThinkingLevels: ["low"],
  steeringQueue: [],
  followUpQueue: [],
};

test("a failed sign-in from the model picker is shown next to it", () => {
  const html = renderToStaticMarkup(
    createElement(ComposerPanels, {
      connected: true,
      controls,
      modelLogin: { waiting: false, error: "Graft could not open the sign-in page." },
      attachments: [],
      onManageModels() {},
    }),
  );
  assert.match(html, /role="alert"/);
  assert.match(html, /Graft could not open the sign-in page\./);
  assert.match(html, /id="model-picker"/);
});

test("a Chat whose model cannot start says why and offers Sign in again", () => {
  const html = renderToStaticMarkup(
    createElement(ComposerPanels, {
      connected: true,
      controls: null,
      controlsError:
        'opencode-go/deepseek-v4.1-flash isn\'t available. Sign in to opencode-go again from the model picker ("Add or manage models…").',
      attachments: [],
      onManageModels() {},
    }),
  );
  assert.doesNotMatch(html, /Starting/);
  assert.match(html, /This Chat can&#x27;t start/);
  assert.match(html, /isn&#x27;t available/);
  assert.match(html, />Sign in again<\/button>/);
});

test("a rate limit or timeout never offers Sign in again: one Retry instead", () => {
  for (const controlsError of ["429 Too Many Requests: rate limit reached", "Request timed out"]) {
    const html = renderToStaticMarkup(
      createElement(ComposerPanels, {
        connected: true,
        controls: null,
        controlsError,
        attachments: [],
        onManageModels() {},
      }),
    );
    assert.doesNotMatch(html, /Sign in again/);
    assert.equal(html.match(/<button/g).length, 1);
    assert.match(html, />Retry<\/button>/);
  }
});
