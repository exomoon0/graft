import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createHostHandler,
  readBlockedSites,
  saveBlockedSites,
} from "../packages/tools/dist/host.js";

test("the one host handler keeps no passwords, merges site rules, and only a chat lifts a block", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "browserkit-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previous = process.env.BROWSERKIT_HOME;
  process.env.BROWSERKIT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSERKIT_HOME;
    else process.env.BROWSERKIT_HOME = previous;
  });
  await saveBlockedSites(["bank.example"], home);
  const rules = {
    blocked: ["extra.example"],
    only: ["only.example"],
    allow: ["lift.example"],
  };
  const extra = [];
  const handler = createHostHandler({
    dataDirectory: home,
    siteRules: () => rules,
    extra: async (request) => {
      extra.push(request);
      return { extra: true };
    },
  });

  const credential = await handler(
    { credential: "login", url: "https://shop.example/" },
    { source: "bridge", scope: "s" },
  );
  assert.deepEqual(credential, {
    provider: null,
    error: "NO_SAVED_LOGIN",
  });

  const bridgeRules = await handler({ siteRules: true }, { source: "bridge", scope: "s" });
  assert.deepEqual(bridgeRules, {
    blocked: ["bank.example", "extra.example"],
    only: ["only.example"],
    allow: [],
  });
  const chatRules = await handler({ siteRules: true }, { source: "chat", scope: "s" });
  assert.deepEqual(chatRules.allow, ["lift.example"], "only the chat source may lift a block");
  const routineRules = await handler({ siteRules: true }, { source: "routine", scope: "r" });
  assert.deepEqual(routineRules.allow, []);
  const externalRules = await handler({ siteRules: true }, { source: "external", scope: "e" });
  assert.deepEqual(externalRules.allow, []);

  assert.deepEqual(
    await handler(
      { savedRead: { url: "https://shop.example/", text: "x" } },
      { source: "bridge", scope: "s" },
    ),
    { extra: true },
  );
  assert.equal(extra.length, 1);
  const bare = createHostHandler({ dataDirectory: home });
  assert.equal(await bare({ nonsense: true }, { source: "bridge", scope: "s" }), undefined);
  assert.deepEqual(await readBlockedSites(home), ["bank.example"]);
});
