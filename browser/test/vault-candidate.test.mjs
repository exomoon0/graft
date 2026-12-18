import assert from "node:assert/strict";
import test from "node:test";
import {
  rememberVaultCandidate,
  vaultCandidate,
} from "../packages/engine/dist/native-browser-vault.js";

test("a login saved from a password-only screen keeps no username it never saw", () => {
  rememberVaultCandidate(
    77,
    {
      url: "https://x.com/i/flow/signup",
      site: "x.com",
      hasPassword: true,
      passwordFilled: true,
      username: "",
      signup: true,
    },
    "agent",
  );
  assert.equal(vaultCandidate(77).username, "");
  assert.equal(Object.hasOwn(vaultCandidate(77), "password"), false);
});

test("a password the agent typed with the keyboard, in one go or in pieces, is the agent's own", async () => {
  const { noteAgentText, agentTyped } =
    await import("../packages/engine/dist/native-browser-password-lock.js");
  const target = { tabId: 91 };
  noteAgentText({ op: "keys", target, keys: "Xk9#" });
  noteAgentText({ op: "keys", target, keys: "q2Lm" });
  assert.equal(agentTyped(91, "Xk9#q2Lm"), true);
  assert.equal(agentTyped(91, "someone-elses"), false);
  assert.equal(agentTyped(92, "Xk9#q2Lm"), false);
});
