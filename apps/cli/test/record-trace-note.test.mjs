import assert from "node:assert/strict";
import test from "node:test";
import { emptyEventsNote, stopRecording, traceNote } from "../dist/record-cmd.js";

test("no note when action events were logged", () => {
  const event = { id: "e1", kind: "click", t: 0, tMs: 0, at: 1000 };
  assert.equal(emptyEventsNote([event]), undefined);
  assert.equal(traceNote("demo", true), undefined);
  assert.equal(traceNote("demo", true, 3), undefined);
});

test("a read trace with no actions in the clip says so (genuinely empty)", () => {
  const note = emptyEventsNote([], { traced: true });
  assert.match(note, /events\[\] is empty/);
  assert.match(note, /trace was read, but no Graft actions fell inside this clip/);
  assert.match(note, /clip\.startedAt is t=0/);
  assert.match(note, /must not invent actions/);
  assert.match(traceNote("demo", true, 0), /no Graft actions fell inside/);
});

test("an unreadable named session says so, not 'no actions'", () => {
  const note = emptyEventsNote([], { chatId: "demo", traced: false });
  assert.match(note, /trace of session demo could not be read/);
  assert.doesNotMatch(note, /graft run/);
  assert.doesNotMatch(note, /graft chats/);
  assert.match(traceNote("demo", false), /could not be read/);
});

test("no trace source reachable points at driving Graft during the recording", () => {
  const note = emptyEventsNote([], { traced: false });
  assert.match(note, /no session trace could be read/);
  assert.match(note, /--chat <session>/);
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
  const out = stopRecording(recording, clips, [], undefined, emptyEventsNote([], { traced: true }));
  assert.equal(out.clip.startedAt, 1_000_000, "top clip t=0 stays the recording start");
  assert.equal(out.clip.durationMs, 3000, "span covers the take: 500ms offset + 2500ms");
  assert.equal(out.clip.width, 1280, "size borrowed from the take when the recording has none");
  assert.equal(out.clips[0].startedAt, 1_000_500, "the tab clip keeps its own first frame");
  assert.deepEqual(out.events, []);
  assert.match(out.note, /events\[\] is empty/);
});

test("stopRecording stamps tMs equal to t on every event", () => {
  const recording = {
    file: "clip.mp4",
    source: "window",
    width: 1280,
    height: 800,
    fps: 30,
    startedAt: 1000,
    durationMs: 2000,
    frames: 60,
  };
  const out = stopRecording(
    recording,
    [],
    [{ id: "e9", kind: "navigate", t: 250, at: 1250 }],
    undefined,
    undefined,
  );
  assert.equal(out.events[0].tMs, 250);
  assert.equal(out.events[0].id, "e1");
});
