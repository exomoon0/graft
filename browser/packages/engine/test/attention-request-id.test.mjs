// bu.handoff({wait:false}) returns the exact HumanRequest id and /remote-view link the daemon's
// /approvals row carries: the formula matches attentionId (clientInstanceId|tabId|startedAt) and
// the in-page API returns requestId/url alongside waiting.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import { attentionRequestId } from "../dist/attention-request-id.js";
import { browserFastApi } from "../dist/code-api-page.js";
import { beginHandoff, endHandoff, handoffFor } from "../dist/native-browser-handoff-state.js";

test("attentionRequestId matches the daemon attentionId formula and stays a valid preview id", async () => {
  const clientInstanceId = "11111111-1111-4111-8111-111111111111";
  const tabId = 42;
  const startedAt = 1_800_000_000_000;
  const expected =
    "w" +
    createHash("sha256")
      .update(`${clientInstanceId}|${tabId}|${startedAt}`)
      .digest("hex")
      .slice(0, 20);
  const actual = await attentionRequestId(clientInstanceId, tabId, startedAt);
  assert.equal(actual, expected);
  assert.match(actual, /^w[0-9a-f]{20}$/);
  assert.equal(`/remote-view/requests/${actual}`.split("/").at(-1), actual);
});

test("bu.handoff wait:false/start:true returns requestId and url from the started hand-off", async () => {
  const calls = [];
  const context = vm.createContext({
    __call: async (request) => {
      calls.push(request);
      return {
        started: true,
        requestId: "w0123456789abcdef0123",
        url: "/remote-view/requests/w0123456789abcdef0123",
      };
    },
    console: { warn() {}, log() {}, error() {}, info() {}, debug() {} },
  });
  vm.runInContext(browserFastApi, context);
  const result = await vm.runInContext(
    'bu.handoff("Finish the check", {wait: false, target: "tab-1", kind: "captcha"})',
    context,
  );
  assert.equal(result.waiting, true);
  assert.equal(result.requestId, "w0123456789abcdef0123");
  assert.equal(result.url, "/remote-view/requests/w0123456789abcdef0123");
  assert.equal(calls[0].handoff.start, true);
  assert.equal(calls[0].handoff.kind, "captcha");
  assert.equal(calls[0].handoff.target, "tab-1");
  const started = beginHandoff(77, "Finish the check", 1_800_000_123_456, { kind: "captcha" });
  assert.equal(started.startedAt, 1_800_000_123_456);
  assert.equal(handoffFor(77)?.startedAt, 1_800_000_123_456);
  endHandoff(77);
  assert.equal(handoffFor(77), undefined);
});
