import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { handleCompanionMessage } from "../dist/companion-requests.js";

const SITE_BOOSTS = "kcfodpkdfapojnbhkgdlpkikipneejpf";

function harness() {
  const sent = [];
  const socket = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const ask = async (request, data) => {
    const requestId = randomUUID();
    const handled = handleCompanionMessage(socket, {
      kind: "companion.request",
      requestId,
      from: SITE_BOOSTS,
      request,
      data,
    });
    assert.equal(handled, true);
    for (let i = 0; i < 50 && !sent.some((m) => m.requestId === requestId); i++)
      await new Promise((done) => setTimeout(done, 5));
    return sent.find((m) => m.requestId === requestId);
  };
  return { ask, socket };
}

// The model-and-chat companion kinds are retired with the embedded agent: they answer as
// errors instead of silently starting anything. (siteMapper and notification keep working;
// they are covered by the site-bridge and web-notification tests.)
test("model.complete is retired: it fails plainly instead of completing", async () => {
  const { ask } = harness();
  const reply = await ask("model.complete", {
    system: "S",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /model\.complete companion request is no longer supported/);
});

test("watch and task companion requests are retired, not started as chats", async () => {
  const { ask } = harness();
  for (const request of ["watch", "task"]) {
    const reply = await ask(request, {
      url: "https://shop.test/lamp",
      title: "Lamp",
      text: "watch this price",
    });
    assert.equal(reply.ok, false, request);
    assert.match(reply.error, /no longer supported/);
  }
});

test("messages that are not companion requests are left alone", () => {
  const { socket } = harness();
  assert.equal(handleCompanionMessage(socket, { kind: "other" }), false);
});
