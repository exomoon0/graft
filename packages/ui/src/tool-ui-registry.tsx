import type { ReactElement } from "react";
import { CodeToolDetails, ShellToolDetails } from "./activity-tool-details.js";
import { isShellTool, toolKind } from "./tool-activity-classification.js";
import type { ToolStep } from "./transcript-model.js";

// Tool-owned UI registry (p2 `tool-ui` pattern): the chat activity view knows no tool names.
// A tool registers its own compact details renderer here; the view asks the registry and falls
// back to a generic result view for tools that never registered. Two built-in renderers (shell
// and code) stay as the predicate fallbacks so existing steps render exactly as before.

export type ToolUiRenderer = (step: ToolStep) => ReactElement | null;

type ToolUiMatcher = string | ((toolName: string) => boolean);

const exactRenderers = new Map<string, ToolUiRenderer>();
const predicateRenderers: { match: (toolName: string) => boolean; render: ToolUiRenderer }[] = [];

/** Registers one tool's details renderer by exact name or predicate. Returns its remover. */
export function registerToolUi(match: ToolUiMatcher, render: ToolUiRenderer): () => void {
  if (typeof match === "string") {
    exactRenderers.set(match, render);
    return () => {
      if (exactRenderers.get(match) === render) exactRenderers.delete(match);
    };
  }
  const entry = { match, render };
  predicateRenderers.push(entry);
  return () => {
    const at = predicateRenderers.indexOf(entry);
    if (at >= 0) predicateRenderers.splice(at, 1);
  };
}

/** Drops every custom registration (tests); the built-in fallbacks are not registrations. */
export function clearCustomToolUi(): void {
  exactRenderers.clear();
  predicateRenderers.length = 0;
}

/**
 * The renderer for a tool name: an exact registration wins, then predicates in registration
 * order, then the built-in shell/code details, then null (the generic fallback view).
 */
export function toolUiRendererFor(toolName: string): ToolUiRenderer | null {
  const exact = exactRenderers.get(toolName);
  if (exact) return exact;
  for (const entry of predicateRenderers) if (entry.match(toolName)) return entry.render;
  if (isShellTool(toolName)) return (step) => <ShellToolDetails step={step} />;
  if (toolKind(toolName) === "code") return (step) => <CodeToolDetails step={step} />;
  return null;
}
