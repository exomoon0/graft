import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ComposerPanels } from "../dist/composer-panels.js";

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
