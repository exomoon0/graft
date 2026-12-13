import assert from "node:assert/strict";
import test from "node:test";
import { createChatTools, createWebsearchChatTool } from "../dist/chat-tools.js";

// The chat websearch tool is the published pi-websearch package behind Graft's
// result contract (bounded workspace spill, errors as error results). These tests
// pin that contract, not pi-websearch's own provider behaviour (covered upstream).

const HIT = "Title: Example\nURL: https://example.com/a\nHighlights:\nhello world";
const rpc = (text) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });

function mockFetch(body, init = {}) {
  const calls = [];
  const fetcher = async (url, request) => {
    calls.push({ url, request, body: JSON.parse(request.body) });
    return new globalThis.Response(body, { status: 200, ...init });
  };
  return { fetcher, calls };
}

test("sends the Exa MCP request through pi-websearch and formats hits", async () => {
  const { fetcher, calls } = mockFetch(rpc(HIT));
  const tool = createWebsearchChatTool(undefined, fetcher);
  assert.equal(tool.name, "websearch");
  assert.match(tool.description, new RegExp(`current year is ${new Date().getFullYear()}`));
  const ok = await tool.execute("c1", { query: "q" }, undefined, undefined);
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0].text, /\[Example\]\(https:\/\/example\.com\/a\)/);
  assert.match(ok.content[0].text, /hello world/);
  assert.match(ok.content[0].text, /Searched with exa/);
  assert.equal(calls[0].url, "https://mcp.exa.ai/mcp");
  assert.equal(calls[0].body.method, "tools/call");
  assert.equal(calls[0].body.params.name, "web_search_exa");
  assert.equal(calls[0].body.params.arguments.query, "q");
});

test("empty results say so without an error; failures are error results", async () => {
  const empty = mockFetch(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }));
  const noHits = await createWebsearchChatTool(undefined, empty.fetcher).execute(
    "c2",
    { query: "q" },
    undefined,
    undefined,
  );
  assert.equal(noHits.isError, undefined);
  assert.match(noHits.content[0].text, /No search results found/);

  const failing = createWebsearchChatTool(
    undefined,
    mockFetch("x", { status: 429 }).fetcher,
  );
  const bad = await failing.execute("c3", { query: "q" }, undefined, undefined);
  assert.equal(bad.isError, true);
  assert.ok(JSON.parse(bad.content[0].text).error.length > 0);
});

test("bounds big results and honours the abort signal", async () => {
  const big = createWebsearchChatTool(
    undefined,
    mockFetch(rpc(`Title: Big\nURL: https://example.com/b\nHighlights:\n${"a".repeat(20_000)}`))
      .fetcher,
  );
  const bounded = await big.execute("c4", { query: "q" }, undefined, undefined);
  assert.ok(bounded.content[0].text.length < 20_000, String(bounded.content[0].text.length));

  const hanging = (_url, request) =>
    new Promise((_resolve, reject) => {
      const keepAlive = globalThis.setTimeout(() => undefined, 5_000);
      request.signal.addEventListener("abort", () => {
        globalThis.clearTimeout(keepAlive);
        reject(request.signal.reason);
      });
    });
  const controller = new globalThis.AbortController();
  const pending = createWebsearchChatTool(undefined, hanging).execute(
    "c5",
    { query: "q" },
    controller.signal,
    undefined,
  );
  controller.abort();
  const stopped = await pending;
  assert.equal(stopped.isError, true);
});

test("websearch is registered as a built-in chat tool", () => {
  const names = createChatTools({
    chatId: "c",
    workingDirectory: "/tmp",
    sessionDirectory: "/tmp/sessions",
    completion: {},
  }).map((tool) => tool.name);
  assert.ok(names.includes("websearch"), names.join(", "));
});
