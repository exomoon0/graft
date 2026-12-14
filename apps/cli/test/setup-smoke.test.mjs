import assert from "node:assert/strict";
import test from "node:test";
import { mcpRegistrationLines, runFirstRunSmoke } from "../dist/setup-smoke.js";

function smoke(over = {}) {
  const lines = [];
  const calls = [];
  const times = [1000, 1720];
  return {
    lines,
    calls,
    deps: {
      run: async (code, options) => {
        calls.push({ code, options });
        return { markdown: "# Example Domain\n\nThis domain is for use in illustrative examples." };
      },
      connected: async () => true,
      say: (line) => lines.push(line),
      now: () => times.shift() ?? 9999,
      ...over,
    },
  };
}

test("a connected browser is read for real in a background tab and timed", async () => {
  const { lines, calls, deps } = smoke();
  const result = await runFirstRunSmoke(deps);
  assert.deepEqual(result, { ok: true, skipped: false, ms: 720 });
  assert.equal(calls.length, 1);
  assert.match(calls[0].code, /browser\.read\("https:\/\/example\.com\/"/);
  assert.equal(calls[0].options.session, "cli-setup-smoke");
  assert.match(lines.join("\n"), /First-run check: read example\.com in your Chrome in 0\.7s/);
  assert.match(lines.join("\n"), /background tab, closed when done/);
});

test("no browser connected is said plainly, with no fake read and no failure", async () => {
  const { lines, calls, deps } = smoke({ connected: async () => false });
  const result = await runFirstRunSmoke(deps);
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(calls.length, 0, "the browser must not be called when nothing is connected");
  assert.match(lines.join("\n"), /no browser is connected yet/);
});

test("a connection probe that throws is also an honest skip", async () => {
  const { lines, deps } = smoke({
    connected: async () => {
      throw new Error("daemon down");
    },
  });
  const result = await runFirstRunSmoke(deps);
  assert.equal(result.skipped, true);
  assert.match(lines.join("\n"), /no browser is connected yet/);
});

test("a failed read warns clearly and never fails setup", async () => {
  const { lines, deps } = smoke({
    run: async () => {
      throw new Error("tab timed out");
    },
  });
  const result = await runFirstRunSmoke(deps);
  assert.equal(result.ok, false);
  assert.equal(result.skipped, false);
  assert.equal(result.ms, 720);
  const text = lines.join("\n");
  assert.match(text, /First-run check warning: could not read example\.com \(tab timed out/);
  assert.match(text, /Setup still finished/);
});

test("an empty page is a warning, not an ok", async () => {
  const { lines, deps } = smoke({ run: async () => ({ markdown: "  ", text: "" }) });
  const result = await runFirstRunSmoke(deps);
  assert.equal(result.ok, false);
  assert.match(lines.join("\n"), /returned no readable text/);
});

test("the MCP lines are copy-paste registration for the common clients", () => {
  const text = mcpRegistrationLines().join("\n");
  assert.match(text, /claude mcp add graft -- graft mcp/);
  assert.match(text, /codex mcp add graft -- graft mcp/);
  assert.match(text, /gemini mcp add graft graft mcp/);
  assert.match(text, /"graft": \{ "command": "graft", "args": \["mcp"\] \}/);
});
