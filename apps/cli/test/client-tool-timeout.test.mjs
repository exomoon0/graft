// A local tool timeout must also cancel the daemon's copy of the call, or a later retry could
// duplicate a write the first call is still performing.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startFakeDaemon } from "./fake-daemon.mjs";

test("a timed-out GraftClient.tool cancels the in-flight daemon call", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-client-tool-timeout-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const data = join(home, "data");
  const previous = process.env.GRAFT_DATA_DIR;
  process.env.GRAFT_DATA_DIR = data;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previous;
  });
  const daemon = await startFakeDaemon(data, {
    results: { "core.tool.call": () => undefined },
  });
  const { GraftClient } = await import("../dist/client.js");
  const client = await GraftClient.connect();
  try {
    await assert.rejects(
      () =>
        client.tool(
          {
            kind: "core.tool.call",
            tool: "browser_code",
            session: "s",
            arguments: { code: "await page.click('#save')" },
          },
          40,
        ),
      /Graft did not answer the browser_code request/,
    );
    for (
      let i = 0;
      i < 100 && !daemon.messages.some((message) => message.kind === "core.tool.cancel");
      i++
    )
      await new Promise((done) => setTimeout(done, 10));
    const call = daemon.messages.find((message) => message.kind === "core.tool.call");
    const cancel = daemon.messages.find((message) => message.kind === "core.tool.cancel");
    assert.ok(call);
    assert.ok(cancel, "a local timeout sends core.tool.cancel");
    assert.equal(cancel.requestId, call.requestId);
  } finally {
    client.close();
    await daemon.close();
  }
});
