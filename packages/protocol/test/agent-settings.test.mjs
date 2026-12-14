import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  AgentSettingsSchema,
  CoreSettingsRequestSchema,
  NativeSettingsReplySchema,
  NativeSettingsRequestSchema,
} from "../dist/index.js";

const base = {
  agentInFront: false,
  hideAgentCursor: false,
  agentTabView: "thumbnails",
};

test("passwordManagerAutofill round-trips through the real settings schemas", () => {
  const core = CoreSettingsRequestSchema.parse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: { passwordManagerAutofill: true },
  });
  assert.equal(core.set.passwordManagerAutofill, true);

  const nativeRequest = NativeSettingsRequestSchema.parse({
    kind: "native.settings",
    requestId: randomUUID(),
    set: { passwordManagerAutofill: false },
  });
  assert.equal(nativeRequest.set.passwordManagerAutofill, false);

  const reply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: { ...base, passwordManagerAutofill: true },
  });
  assert.equal(reply.settings.passwordManagerAutofill, true);

  const partial = AgentSettingsSchema.partial().parse({ passwordManagerAutofill: true });
  assert.equal(partial.passwordManagerAutofill, true);
});

test("older replies without passwordManagerAutofill still parse, defaulting off", () => {
  const reply = NativeSettingsReplySchema.parse({
    kind: "native.settings.result",
    requestId: randomUUID(),
    settings: { ...base },
  });
  assert.equal(reply.settings.passwordManagerAutofill, false);
});

test("the settings schema stays strict about unknown keys", () => {
  const parsed = CoreSettingsRequestSchema.safeParse({
    kind: "core.settings",
    requestId: randomUUID(),
    set: { noSuchSetting: true },
  });
  assert.equal(parsed.success, false);
});
