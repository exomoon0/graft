// The daemon -> extension push gate: a new-kind frame (graft.trigger.sync) may only reach a
// socket that negotiated the capability AND reports the installed build. Legacy or mismatched
// sockets get the reload ack they already understand, never the unknown frame (the 4003 bug).
import assert from "node:assert/strict";
import test from "node:test";
import {
  EXTENSION_BUILD_MISMATCH_MESSAGE,
  extensionBuildMismatch,
  extensionBuildMismatchMessage,
  extensionPushDecision,
  heartbeatReloadFrameFor,
  noteExecutorIdentity,
  noteReportedExtensionBuild,
  noteTriggerSyncCapability,
  reportedExtensionBuild,
  triggerSyncCapable,
} from "../dist/extension-build.js";

const INSTALLED = "build-208";

test("same-build capable extension receives the new frame", () => {
  assert.equal(extensionPushDecision(INSTALLED, INSTALLED, true), "send");
  // Not yet heartbeated but inventory-capable: the capability proves the handler exists.
  assert.equal(extensionPushDecision(undefined, INSTALLED, true), "send");
  // No build-info installed (dev): nothing to mismatch against.
  assert.equal(extensionPushDecision("anything", undefined, true), "send");
});

test("different-build capable extension is reload-first, never sent the frame", () => {
  assert.equal(extensionPushDecision("build-207", INSTALLED, true), "reload");
  assert.equal(extensionPushDecision(null, INSTALLED, true), "reload");
});

test("legacy extension without the capability reloads instead of dying on 4003", () => {
  assert.equal(extensionPushDecision("build-207", INSTALLED, false), "reload");
  assert.equal(extensionPushDecision(null, INSTALLED, false), "reload");
  // No installed build to reload toward: hold rather than loop a reload that can't match.
  assert.equal(extensionPushDecision(null, undefined, false), "hold");
});

test("unknown capability holds the push", () => {
  assert.equal(extensionPushDecision(INSTALLED, INSTALLED, undefined), "hold");
  assert.equal(extensionPushDecision(undefined, undefined, undefined), "hold");
});

test("per-socket notes round-trip and the reload frame carries the socket identity", () => {
  const socket = {};
  assert.equal(triggerSyncCapable(socket), undefined);
  assert.equal(reportedExtensionBuild(socket), undefined);
  assert.equal(heartbeatReloadFrameFor(socket), undefined);
  noteTriggerSyncCapability(socket, true);
  const clientId = "11111111-1111-4111-8111-111111111111";
  const runId = "22222222-2222-4222-8222-222222222222";
  noteExecutorIdentity(socket, clientId, runId);
  noteReportedExtensionBuild(socket, INSTALLED);
  assert.equal(triggerSyncCapable(socket), true);
  assert.equal(reportedExtensionBuild(socket), INSTALLED);
  assert.deepEqual(heartbeatReloadFrameFor(socket), {
    kind: "browser.executor.heartbeat.ack",
    clientInstanceId: clientId,
    browserRunId: runId,
    reload: true,
  });
  // A socket that reported no build stores null (legacy), distinct from not-yet-reported.
  const legacy = {};
  noteReportedExtensionBuild(legacy, undefined);
  assert.equal(reportedExtensionBuild(legacy), null);
});

test("build mismatch detection names the exact reload line and treats unknown as not-yet-known", () => {
  assert.equal(extensionBuildMismatch("build-207", "build-208"), true);
  assert.equal(extensionBuildMismatch(null, "build-208"), true);
  assert.equal(extensionBuildMismatch(undefined, "build-208"), false);
  assert.equal(extensionBuildMismatch("build-208", "build-208"), false);
  assert.equal(extensionBuildMismatch("build-207", undefined), false);
  assert.equal(
    extensionBuildMismatchMessage("build-207", "build-208"),
    EXTENSION_BUILD_MISMATCH_MESSAGE,
  );
  assert.equal(
    EXTENSION_BUILD_MISMATCH_MESSAGE,
    "Extension build mismatch — reload Graft in chrome://extensions",
  );
});
