import assert from "node:assert/strict";
import test from "node:test";
import { emptyEventsNote, stopRecording, traceNote } from "../dist/record-cmd.js";

test("no note when action events were logged", () => {
  const event = { id: "e1", kind: "click", t: 0, at: 1000 };
  assert.equal(emptyEventsNote([event]), undefined);
  assert.equal(traceNote("chat-1", true), undefined);
});

test("empty events say why, and never point at the removed chat commands", () => {
  const note = emptyEventsNote([]);
  assert.match(note, /events\[\] is empty/);
  assert.match(note, /clip\.startedAt is t=0/);
  assert.match(note, /must not invent actions/);
  assert.doesNotMatch(note, /graft run/);
  assert.doesNotMatch(note, /graft chats/);
  assert.doesNotMatch(note, /use --chat/);
  // --chat is named only to say it cannot fill the list.
  assert.match(note, /--chat does not fill/);
  assert.match(traceNote("chat-1", false), /events\[\] is empty/);
  assert.match(traceNote(undefined, false), /events\[\] is empty/);
});

test("stopRecording keeps the recording clip clock above per-tab clips", () => {
  const recording = {
    file: "takes/",
    source: "tabs",
    width: 0,
    height: 0,
    fps: 30,
    startedAt: 1_000_000,
    durationMs: 0,
    frames: 0,
  };
  const clips = [
    {
      ...recording,
      file: "takes/7.mp4",
      width: 1280,
      height: 720,
      tabId: 7,
      startedAt: 1_000_500,
      durationMs: 2500,
      frames: 75,
    },
  ];
  const out = stopRecording(recording, clips, [], undefined, emptyEventsNote([]));
  assert.equal(out.clip.startedAt, 1_000_000, "top clip t=0 stays the recording start");
  assert.equal(out.clip.durationMs, 3000, "span covers the take: 500ms offset + 2500ms");
  assert.equal(out.clip.width, 1280, "size borrowed from the take when the recording has none");
  assert.equal(out.clips[0].startedAt, 1_000_500, "the tab clip keeps its own first frame");
  assert.deepEqual(out.events, []);
  assert.match(out.note, /events\[\] is empty/);
});
