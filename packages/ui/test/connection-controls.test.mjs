import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerPanels } from "../dist/composer-panels.js";
import { HomeStart } from "../dist/home-start.js";

const model = {
  provider: "fixture",
  id: "cached",
  name: "Cached model",
  thinkingLevels: ["high"],
  defaultThinkingLevel: "high",
};
const controls = {
  effectiveModel: model,
  availableModels: [model],
  thinkingLevel: "high",
  availableThinkingLevels: ["high"],
  steeringQueue: [],
  followUpQueue: [],
};
test("disconnected chat hides cached model, thinking, usage, and tool controls", () => {
  const html = renderToStaticMarkup(
    createElement(ComposerPanels, { connected: false, controls, attachments: [] }),
  );
  assert.match(html, /Connecting/);
  assert.doesNotMatch(html, /Cached model|model-picker|thinking-picker|pi-tools-toggle/);
});
test("connected composer carries one model pill with the effort inline, never a thinking pill", () => {
  const html = renderToStaticMarkup(
    createElement(ComposerPanels, {
      connected: true,
      controls,
      attachments: [],
      mode: "followUp",
      running: false,
      onMode() {},
      onModel() {},
      onThinking() {},
      onRemoveAttachment() {},
    }),
  );
  assert.match(html, /Cached model · High/, "the single pill carries model and effort");
  assert.doesNotMatch(html, /thinking-picker/, "no standalone thinking pill in the composer");
});

test("new tab hides its saved model catalog while disconnected", () => {
  const html = renderToStaticMarkup(
    createElement(HomeStart, {
      active: [],
      props: {
        connected: false,
        projectId: "",
        modelCatalog: { defaultModel: model, models: [model] },
        openChatIds: new Set(),
        onAsk() {},
        onOpenChat() {},
        onCatalog() {},
        onManageRoutines() {},
      },
    }),
  );
  assert.match(html, /Connecting/);
  assert.doesNotMatch(html, /Cached model|home-model-picker|home-thinking-picker/);
});
