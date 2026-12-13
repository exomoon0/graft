import assert from "node:assert/strict";
import test from "node:test";
import { settingsCommand } from "../dist/settings.js";

test("graft settings can turn human-like input on for a stealth run", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ humanLikeInput: set?.humanLikeInput === true }];
    },
  };
  const code = await settingsCommand(client, ["set", "humanLikeInput=true"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ humanLikeInput: true }]);
});

test("graft settings can turn password-manager autofill on", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ passwordManagerAutofill: set?.passwordManagerAutofill === true }];
    },
  };
  const code = await settingsCommand(client, ["set", "passwordManagerAutofill=true"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ passwordManagerAutofill: true }]);
});

test("graft settings leaves password-manager autofill off when set false", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ passwordManagerAutofill: set?.passwordManagerAutofill === true }];
    },
  };
  const code = await settingsCommand(client, ["set", "passwordManagerAutofill=false"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ passwordManagerAutofill: false }]);
});

test("graft settings can hide the agent cursor (its switch left the UI, the CLI stays)", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ hideAgentCursor: set?.hideAgentCursor === true }];
    },
  };
  const code = await settingsCommand(client, ["set", "hideAgentCursor=true"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ hideAgentCursor: true }]);
});

test("graft settings can show the agent cursor again when set false", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ hideAgentCursor: set?.hideAgentCursor === true }];
    },
  };
  const code = await settingsCommand(client, ["set", "hideAgentCursor=false"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ hideAgentCursor: false }]);
});

test("graft settings leaves human-like input off when set false", async () => {
  const seen = [];
  const client = {
    settings: async (set) => {
      seen.push(set);
      return [{ humanLikeInput: false }];
    },
  };
  const code = await settingsCommand(client, ["set", "humanLikeInput=false"]);
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ humanLikeInput: false }]);
});
