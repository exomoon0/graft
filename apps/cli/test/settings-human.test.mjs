import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AgentSettingsSchema,
  CoreSettingsRequestSchema,
  NativeSettingsReplySchema,
} from "@graft/protocol";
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

test("passwordManagerAutofill set then get round-trips through the real protocol schemas", async () => {
  // A fake daemon+extension boundary that validates both directions with the real schemas:
  // the request the CLI sends must parse as core.settings, and the reply it prints must parse
  // as native.settings.result carrying the key the user set.
  const stored = {
    agentInFront: false,
    hideAgentCursor: false,
    agentTabView: "thumbnails",
    recordAgentTabs: false,
    humanLikeInput: false,
    permissionMode: "guard",
    passwordManagerAutofill: false,
    tabMode: "shared-group",
  };
  const client = {
    settings: async (set) => {
      const request = CoreSettingsRequestSchema.parse({
        kind: "core.settings",
        requestId: randomUUID(),
        ...(set ? { set } : {}),
      });
      Object.assign(stored, request.set ?? {});
      const reply = NativeSettingsReplySchema.parse({
        kind: "native.settings.result",
        requestId: randomUUID(),
        settings: stored,
      });
      return [reply.settings];
    },
  };
  const printed = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    printed.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await settingsCommand(client, ["set", "passwordManagerAutofill=true"]), 0);
    assert.equal(await settingsCommand(client, ["get"]), 0);
  } finally {
    process.stdout.write = original;
  }
  const objects = printed.filter((chunk) => chunk.startsWith("{"));
  const shown = JSON.parse(objects.at(-1));
  assert.equal(shown.passwordManagerAutofill, true);
});

test("tabMode set then get round-trips through the real protocol schemas", async () => {
  // A fake daemon+extension boundary validating both directions with the real schemas: the
  // request the CLI sends must parse as core.settings without hanging or dropping the key,
  // and the reply it prints must parse as native.settings.result carrying tabMode.
  const stored = {
    agentInFront: false,
    hideAgentCursor: false,
    agentTabView: "thumbnails",
    recordAgentTabs: false,
    humanLikeInput: false,
    permissionMode: "guard",
    passwordManagerAutofill: false,
    tabMode: "shared-group",
  };
  const client = {
    settings: async (set) => {
      const request = CoreSettingsRequestSchema.parse({
        kind: "core.settings",
        requestId: randomUUID(),
        ...(set ? { set } : {}),
      });
      Object.assign(stored, request.set ?? {});
      const reply = NativeSettingsReplySchema.parse({
        kind: "native.settings.result",
        requestId: randomUUID(),
        settings: stored,
      });
      return [reply.settings];
    },
  };
  const printed = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    printed.push(String(chunk));
    return true;
  };
  try {
    // Unset profile: get shows the default explicitly, not an absent key.
    assert.equal(await settingsCommand(client, ["get"]), 0);
    assert.equal(await settingsCommand(client, ["set", "tabMode=separate-window"]), 0);
    assert.equal(await settingsCommand(client, ["set", "tabMode=per-agent-group"]), 0);
    assert.equal(await settingsCommand(client, ["get"]), 0);
  } finally {
    process.stdout.write = original;
  }
  const shown = printed.filter((chunk) => chunk.startsWith("{")).map((chunk) => JSON.parse(chunk));
  assert.equal(shown[0].tabMode, "shared-group");
  assert.equal(shown[1].tabMode, "separate-window");
  assert.equal(shown[2].tabMode, "per-agent-group");
  assert.equal(shown[3].tabMode, "per-agent-group");
});

test("an unknown tabMode is rejected by the CLI and by the schema, never silently kept", async () => {
  let calls = 0;
  const client = {
    settings: async () => {
      calls += 1;
      return [{}];
    },
  };
  await assert.rejects(settingsCommand(client, ["set", "tabMode=sideways"]), (error) => {
    assert.match(error.message, /Unknown tabMode sideways/);
    assert.match(error.message, /shared-group, per-agent-group, separate-window/);
    return true;
  });
  assert.equal(calls, 0, "nothing was sent to Chrome");

  const valid = {
    agentInFront: false,
    hideAgentCursor: false,
    agentTabView: "thumbnails",
    recordAgentTabs: false,
    humanLikeInput: false,
    permissionMode: "guard",
    passwordManagerAutofill: false,
    tabMode: "shared-group",
  };
  assert.equal(AgentSettingsSchema.safeParse(valid).success, true);
  assert.equal(AgentSettingsSchema.safeParse({ ...valid, tabMode: "sideways" }).success, false);
  assert.equal(
    AgentSettingsSchema.parse(valid).tabMode,
    "shared-group",
    "the default is explicit in the schema",
  );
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
