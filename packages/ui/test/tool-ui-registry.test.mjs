import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { ChatActivityGroup } from "../dist/chat-activity.js";
import { clearCustomToolUi, registerToolUi, toolUiRendererFor } from "../dist/tool-ui-registry.js";

function step(overrides = {}) {
  return {
    key: "k1",
    toolCallId: "c1",
    toolName: "weather_lookup",
    arguments: { city: "Oslo" },
    state: "complete",
    partialResult: "",
    result: "sunny",
    isError: false,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function renderStep(stepValue) {
  return renderToStaticMarkup(
    createElement(ChatActivityGroup, { group: { key: "g1", steps: [stepValue] } }),
  );
}

test("an unregistered tool falls back to the generic result view", () => {
  clearCustomToolUi();
  assert.equal(toolUiRendererFor("weather_lookup"), null);
  const html = renderStep(step());
  assert.match(html, /sunny/, "generic fallback shows the tool result");
});

test("a tool-owned renderer replaces the generic fallback for its own tool only", () => {
  clearCustomToolUi();
  const off = registerToolUi("weather_lookup", (s) =>
    createElement("p", { className: "weather-card" }, `Oslo: ${s.result}`),
  );
  try {
    assert.match(renderStep(step()), /weather-card/);
    assert.match(renderStep(step()), /Oslo: sunny/);
    assert.doesNotMatch(
      renderStep(step({ toolName: "other_tool", result: "elsewhere" })),
      /weather-card/,
    );
  } finally {
    off();
  }
  assert.doesNotMatch(renderStep(step()), /weather-card/, "the remover restores the fallback");
});

test("predicate registrations match by pattern and exact names win over them", () => {
  clearCustomToolUi();
  const offPredicate = registerToolUi(
    (name) => name.startsWith("weather"),
    () => createElement("p", null, "predicate-card"),
  );
  const offExact = registerToolUi("weather_lookup", () => createElement("p", null, "exact-card"));
  try {
    assert.match(renderStep(step()), /exact-card/);
    assert.match(renderStep(step({ toolName: "weather_alerts" })), /predicate-card/);
  } finally {
    offExact();
    offPredicate();
  }
});

test("shell and code steps keep their built-in details without any registration", () => {
  clearCustomToolUi();
  const shell = renderStep(
    step({ toolName: "bash", arguments: { command: "ls" }, result: "files" }),
  );
  assert.match(shell, /activity-shell-command/);
  assert.match(shell, /\$ ls/);
  const code = renderStep(step({ toolName: "codemode", arguments: { code: "1+1" }, result: "2" }));
  assert.match(code, /activity-code-source/);
  assert.match(code, /1\+1/);
});
