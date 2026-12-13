import { resolve } from "node:path";
import type { defineTool } from "@earendil-works/pi-coding-agent";
import {
  createWebsearchTool as createPiWebsearchTool,
  type WebsearchToolParams,
} from "pi-websearch";
import { boundedResult, textResult } from "./site-tool-output.js";
import type { BrowserNameProvider, McpBridge } from "./browser-code-tool.js";
import { createBrowserTools } from "./browser-code-tool.js";
import type { SiteRulesProvider } from "./browser-host-requests.js";
import type { BrowserToolRunner } from "./browser-tool.js";
import { createAskUserTool } from "./ask-user-tool.js";
import { createCapabilityTools, type CapabilityToolHost } from "./capability-tools.js";
import { createClockTool } from "./clock-tool.js";
import { createCrawlTool } from "./crawl-tool.js";
import { createExtractTool } from "./extract-tool.js";
import { createSiteMapperTool } from "./site-mapper-tool.js";
import { fastToolModel, siteToolModel, type CompletionOptions } from "./text-completion.js";

import { createThreadTools, type ThreadToolHost } from "./thread-tools.js";

export interface ChatToolInput {
  chatId: string;
  workingDirectory: string;
  sessionDirectory: string;
  completion: CompletionOptions;
  browserTool?: BrowserToolRunner | undefined;
  threadToolHost?: ThreadToolHost | undefined;
  capabilityToolHost?: CapabilityToolHost | undefined;
  siteRules?: SiteRulesProvider | undefined;
  browserName?: BrowserNameProvider | undefined;
  /** Connected MCP tools callable inside browser_code. */
  mcp?: McpBridge | undefined;
}

/** The tools a new chat registers. The session opener and the agent-surface export both use this. */
export function createChatTools(input: ChatToolInput): ReturnType<typeof defineTool>[] {
  const browserOptions = {
    ...(input.siteRules ? { siteRules: input.siteRules } : {}),
    ...(input.browserName ? { browserName: input.browserName } : {}),
    ...(input.mcp ? { mcp: input.mcp } : {}),
    model: fastToolModel(input.completion),
  };
  return [
    ...createBrowserTools(
      input.chatId,
      input.browserTool,
      input.workingDirectory,
      resolve(input.sessionDirectory, "..", "site-skills"),
      browserOptions,
    ),
    ...createThreadTools(input.chatId, input.threadToolHost),
    ...createCapabilityTools(input.chatId, input.capabilityToolHost),
    createClockTool(),
    createSiteMapperTool(input.chatId, input.workingDirectory, siteToolModel(input.completion)),
    createCrawlTool(input.chatId, input.workingDirectory, siteToolModel(input.completion)),
    createExtractTool(input.completion, input.workingDirectory),
    createWebsearchChatTool(input.workingDirectory),
    createAskUserTool(input.chatId),
  ];
}

/**
 * The chat's websearch tool, from the published pi-websearch package. Graft keeps only its
 * result contract: big results are bounded to a workspace file (boundedResult) and a failed
 * search is an error result, as before.
 */
export function createWebsearchChatTool(
  workingDirectory?: string,
  fetcher?: typeof fetch,
): ReturnType<typeof defineTool> {
  const piTool = createPiWebsearchTool(fetcher ? { fetchImpl: fetcher } : {});
  const year = new Date().getFullYear();
  return {
    ...piTool,
    description: `${piTool.description}\nThe current year is ${year}. Use this year when searching for recent information or current events.`,
    execute: async (
      toolCallId: string,
      params: WebsearchToolParams,
      signal: AbortSignal | undefined,
    ) => {
      const result = await piTool.execute(
        toolCallId,
        params,
        signal,
        undefined,
        undefined as never,
      );
      const text =
        result.content.find((item) => item.type === "text")?.text ?? "";
      if (result.details?.error) return textResult({ error: text }, true);
      return boundedResult(text, workingDirectory, "websearch", params.query, "md");
    },
  } as unknown as ReturnType<typeof defineTool>;
}
