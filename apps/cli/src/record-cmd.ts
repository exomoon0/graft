// `graft record start|stop`, plus the browserkit `record gif|video|trace` the command overrides.
// start leaves a real-window/screen capture running (or switches on Graft's hidden tab takes); stop
// writes the final events.json in the folder. The folder is self-contained: frames, clip.mp4 and a
// log an editor can trust.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import {
  defaultFolder,
  ffprobeBinary,
  frameSize,
  loadState,
  saveState,
  startCapture,
  stopCapture,
  type RecordOptions,
  type RecordState,
  type Source,
} from "./record-capture.js";
import {
  clipScale,
  collectRecordEvents,
  normalizeVideoEvents,
  tabClips,
  writeEvents,
  type ClipMeta,
  type RecordingEvents,
  type TerminalCast,
  type VideoEvent,
} from "./record-events.js";
import { readTraceWindow, readTraceWindowAllSessions } from "./trace-log.js";
import { useRecordingBrowser } from "./record-browsers.js";
import {
  refuseIfRecording,
  releasePointer,
  requireDaemon,
  stopTarget,
  writePointer,
} from "./record-state.js";
import { saveTabTakes, type SavedTake } from "./record-takes.js";
import { attachTerminal, keptTerminal, readRecording, runTerminal } from "./record-terminal.js";
import { dropFrames, stutterVerdict } from "./record-truth.js";

/** A stable UUID for a named session's runtime (the daemon keys runtimes by it). */
function sessionChatId(chatId: string, session: string): string {
  const hex = createHash("sha256").update(`${chatId}\u0000${session}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The CLI session whose cells collect takes; its own tab is never a requested recording target. */
export const RECORD_SESSION = "graft-record";

export const log = (line: string): boolean => process.stdout.write(line + "\n");

/** A fake ffmpeg (GRAFT_FFMPEG or --ffmpeg) is a test take: it needs no daemon. */
function testTake(opts: RecordOptions): boolean {
  return !!(opts.ffmpeg ?? process.env.GRAFT_FFMPEG);
}

function sourceOf(args: Args): Source {
  if (args.positional.includes("tabs") || args.flags?.tabs === true) return "tabs";
  if (args.positional.includes("screen") || args.flags?.screen === true) return "screen";
  if (
    args.positional.includes("chrome") ||
    args.positional.includes("window") ||
    args.flags?.window !== undefined
  )
    return "window";
  return "window";
}

function mouseOption(args: Args): { noMouse?: true } {
  return args.flags["no-mouse"] === true ? { noMouse: true } : {};
}

function optionsOf(args: Args): RecordOptions {
  const out = typeof args.flags?.out === "string" ? args.flags.out : undefined;
  const ffmpeg = typeof args.flags?.ffmpeg === "string" ? args.flags.ffmpeg : undefined;
  const ffprobe = typeof args.flags?.ffprobe === "string" ? args.flags.ffprobe : undefined;
  return {
    source: sourceOf(args),
    fps: Number(args.flags?.fps ?? 30),
    ...(out ? { out } : {}),
    ...(ffmpeg ? { ffmpeg } : {}),
    ...(ffprobe ? { ffprobe } : {}),
    ...mouseOption(args),
    log,
  };
}

async function start(host: DaemonHost, args: Args): Promise<number> {
  const opts = optionsOf(args);
  refuseIfRecording();
  if (!testTake(opts)) await requireDaemon(() => host.connect());
  const folder = defaultFolder(opts.out);
  mkdirSync(folder, { recursive: true });
  writePointer({ folder, ...(opts.out ? { out: opts.out } : {}) });
  const state = await startCapture(folder, opts);
  if (host.browser) {
    state.browser = host.browser;
    saveState(folder, state);
  }
  if (opts.source === "tabs") await armTabTakes(host, state);
  // --chat names the session (chat) whose trace stop reads for action events; with
  // --tabs it also selects whose tab takes stop collects.
  const chatId = typeof args.flags?.chat === "string" ? args.flags.chat : undefined;
  if (chatId) {
    state.chatId = chatId;
    saveState(folder, state);
  }
  // A log exists from the first moment: the folder is never missing events.json, even if stop is
  // never called (the metadata says the recording is still open).
  const size = frameSize(folder, ffprobeBinary(opts));
  const clip = {
    file: state.source === "tabs" ? "takes/" : "clip.mp4",
    source: state.source,
    ...size,
    fps: state.fps,
    startedAt: state.startedAt,
    durationMs: 0,
    frames: 0,
  };
  const terminal = keptTerminal(folder);
  await writeEvents(folder, {
    version: 1,
    recorder: "graft",
    clock: "clip",
    clip,
    events: [],
    ...(terminal ? { terminal } : {}),
    note: "Recording in progress; run `graft record stop` to finish the log.",
  });
  log(`Recording ${state.source} into ${folder}`);
  if (state.source === "tabs") log("Graft's hidden tab takes are on; they are collected at stop.");
  else log("Keep the window unminimized. Run `graft record stop` when done.");
  if (!chatId)
    log(
      "Tip: pass --chat <session> to start and stop to scope this recording to one session " +
        "(the recommended default); without it, stop logs every session's actions.",
    );
  return 0;
}

/** Turn on per-tab takes for this recording. A missing daemon still leaves a folder stop can finish. */
async function armTabTakes(host: DaemonHost, state: RecordState): Promise<void> {
  try {
    const client = await host.connect();
    const browsers = await client.settings(undefined, 3_000);
    const was = browsers.some((browser) => browser.recordAgentTabs === true);
    state.recordAgentTabsWas = was;
    if (!was) await client.settings({ recordAgentTabs: true }, 3_000);
    saveState(state.folder, state);
  } catch {
    // No Chrome: stop still writes a clip for every tab the trace opened.
  }
}

/**
 * Tab ids the engine recorded during this recording. With --chat, the chat's takes; without one,
 * every take that started after the recording did, except the recorder's own cell tab (the tab in
 * front when stop runs its collection code, which was never a requested target).
 */
export async function recordedTabIds(
  run: (code: string) => Promise<unknown>,
  chatId: string | undefined,
  startedAt: number,
  ownChatId: string | undefined = sessionChatId("external", RECORD_SESSION),
): Promise<number[]> {
  try {
    const listed = (await run(
      `return await browser.takes(${chatId ? JSON.stringify(chatId) : ""})`,
    )) as { tabId?: unknown; startedAt?: unknown; chatId?: unknown }[] | undefined;
    if (!Array.isArray(listed)) return [];
    return listed.flatMap((take) => {
      if (typeof take?.tabId !== "number") return [];
      if (chatId) return [take.tabId];
      if (take.chatId === ownChatId) return [];
      return typeof take.startedAt === "number" && take.startedAt < startedAt ? [] : [take.tabId];
    });
  } catch {
    return [];
  }
}

function flagString(args: Args, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

function stopFolder(args: Args): string {
  const out = flagString(args, "out");
  return stopTarget(out ? defaultFolder(out) : undefined);
}

/** The chat usually starts after the recording, so stop can name it too. */
function nameStopChat(state: RecordState, args: Args): void {
  const chat = flagString(args, "chat");
  if (chat) state.chatId = chat;
}

function clipDuration(frames: number, fps: number): number {
  if (frames <= 1) return 0;
  return Math.round(((frames - 1) / fps) * 1000);
}

function baseClip(
  state: RecordState,
  size: { width: number; height: number },
  durationMs: number,
): ClipMeta {
  return {
    file: state.source === "tabs" ? "takes/" : "clip.mp4",
    source: state.source,
    ...size,
    fps: state.fps,
    startedAt: state.startedAt,
    durationMs,
    frames: state.frames,
    ...clipScale(size, Number(process.env.GRAFT_RECORDING_DPR) || undefined),
    ...(state.dropped === undefined ? {} : { dropped: state.dropped }),
    ...(state.dup === undefined ? {} : { dup: state.dup }),
  };
}

async function clipsForStop(
  host: DaemonHost,
  state: RecordState,
  events: VideoEvent[],
  clip: ClipMeta,
): Promise<ClipMeta[]> {
  if (state.source !== "tabs") return [];
  const recorded = await recordedTabIds(
    (code) => host.runInBrowser(code, { session: RECORD_SESSION, timeoutMs: 8_000 }),
    state.chatId,
    state.startedAt,
  );
  const tabIds = [
    ...new Set([
      ...events.flatMap((event) => (event.tabId === undefined ? [] : [event.tabId])),
      ...recorded,
    ]),
  ];
  const takes = await saveTabTakes(
    (code) => host.runInBrowser(code, { session: RECORD_SESSION, timeoutMs: 60_000 }),
    state.folder,
    tabIds,
  ).catch(() => new Map<number, SavedTake>());
  if (tabIds.length && !takes.size)
    log(
      "No tab takes could be copied (is Chrome open with Graft?); clips keep the recording's clock.",
    );
  return tabClips(events, clip, recorded, takes);
}

/** Put recordAgentTabs back when this recording was the one that turned it on. */
async function releaseTabTakes(host: DaemonHost, state: RecordState): Promise<void> {
  if (state.source !== "tabs" || state.recordAgentTabsWas !== false) return;
  try {
    const client = await host.connect();
    await client.settings({ recordAgentTabs: false }, 3_000);
  } catch {
    // The setting stays on if Chrome is gone; the user can turn it off.
  }
}

/**
 * Why events[] is empty, or undefined when actions were logged. Stop reads the session
 * trace lines inside the clip window (--chat <session>, else every session), so an empty
 * list after a successful read means genuinely no actions ran in the clip; an unreadable
 * source says so instead. Either way clip timing stays recorded on the clip clock.
 */
export function emptyEventsNote(
  events: readonly VideoEvent[],
  opts: { chatId?: string | undefined; traced?: boolean } = {},
): string | undefined {
  if (events.length > 0) return undefined;
  const clock =
    "The clip timing (clip.startedAt is t=0 on the clip clock, each event's t/tMs is ms from " +
    "there and at is epoch ms), frames and any terminal cast are still recorded; an editor " +
    "must not invent actions that are not in this file.";
  if (opts.traced === false && opts.chatId)
    return (
      `events[] is empty: the trace of session ${opts.chatId} could not be read, so click, ` +
      `type, press, scroll, navigate and tab-switch actions are not logged. ${clock}`
    );
  if (opts.traced === false)
    return (
      "events[] is empty: no session trace could be read (drive Graft with browser_code " +
      "cells or name --chat <session> at start or stop), so click, type, press, scroll, " +
      `navigate and tab-switch actions are not logged. ${clock}`
    );
  return (
    "events[] is empty: the session trace was read, but no Graft actions fell inside this " +
    `clip. ${clock}`
  );
}

/** Back-compatible alias: traced=true kept meaning "trace read"; count settles the empty case. */
export function traceNote(
  chatId: string | undefined,
  traced: boolean,
  eventCount = traced ? 1 : 0,
): string | undefined {
  if (traced && eventCount > 0) return undefined;
  return emptyEventsNote([], { chatId, traced });
}

/**
 * Collect action events for stop from the session trace inside the clip window.
 * `--chat <session>` reads only that session's trace lines; without one, every
 * session's lines except the recorder's own cell session are read. Best effort:
 * an unreadable trace yields no events and `traced: false` for the note.
 */
export async function collectStopEvents(
  state: RecordState,
  now: number = Date.now(),
): Promise<{ events: VideoEvent[]; traced: boolean }> {
  try {
    const records = state.chatId
      ? await readTraceWindow(state.chatId, state.startedAt, now)
      : await readTraceWindowAllSessions(state.startedAt, now, RECORD_SESSION);
    return {
      events: collectRecordEvents({ t0: state.startedAt, records }),
      traced: true,
    };
  } catch {
    return { events: [], traced: false };
  }
}

export function stopRecording(
  clip: ClipMeta,
  clips: ClipMeta[],
  events: VideoEvent[],
  terminal: TerminalCast | undefined,
  note: string | undefined,
): RecordingEvents {
  // clip stays the recording clip: its startedAt is the events'/terminal's t=0. Per-tab
  // clips keep their own startedAt in clips[]; borrow only their size and overall span here.
  const spanEnd = clips.reduce(
    (end, tab) => Math.max(end, (tab.startedAt || clip.startedAt) + tab.durationMs),
    clip.startedAt,
  );
  const first = clips[0];
  const top: ClipMeta = {
    ...clip,
    ...(first && (!clip.width || !clip.height) ? { width: first.width, height: first.height } : {}),
    ...(spanEnd > clip.startedAt
      ? { durationMs: Math.max(clip.durationMs, spanEnd - clip.startedAt) }
      : {}),
  };
  return {
    version: 1,
    recorder: "graft",
    clock: "clip",
    clip: top,
    ...(clips.length > 0 ? { clips } : {}),
    events: normalizeVideoEvents(events),
    ...(terminal ? { terminal } : {}),
    ...(note ? { note } : {}),
  };
}

async function stop(host: DaemonHost, args: Args): Promise<number> {
  const folder = stopFolder(args);
  const before = loadState(folder);
  if (!host.browser && before.browser) host.pinBrowser(before.browser);
  useRecordingBrowser(args, host.browser);
  const opts: RecordOptions = {
    source: before.source,
    ffmpeg: before.ffmpeg,
    log,
    ...(args.flags?.["defer-clip"] ? { deferClip: true } : {}),
  };
  const state = await stopCapture(folder, opts);
  releasePointer(folder);
  nameStopChat(state, args);
  const size = frameSize(folder, ffprobeBinary(opts));
  const clip = baseClip(state, size, clipDuration(state.frames, state.fps));
  // Real actions from the opted-in session trace inside the clip window, on the clip
  // clock (clip.startedAt is t=0; each event's t/tMs is its offset, `at` its epoch ms).
  const { events, traced } = await collectStopEvents(state);
  const clips = await clipsForStop(host, state, events, clip);
  await releaseTabTakes(host, state);
  // Decided before events.json is written, so a refused take says so in the folder itself, not
  // only in the exit code (a refused 12% take otherwise looked like a good one).
  const verdict = stutterVerdict(clip, args.flags?.["allow-stutter"] === true);
  const note = emptyEventsNote(events, { chatId: state.chatId, traced });
  const recording = stopRecording(clip, clips, events, keptTerminal(folder), note);
  await writeEvents(
    folder,
    verdict.message ? { ...recording, stutter: verdict.message } : recording,
  );
  log(`Stopped. ${state.frames} frames, ${events.length} action(s). Folder: ${folder}`);
  if (note) log("No action events were logged (events[] is empty; events.json says why).");
  if (state.encodePid) log("clip.mp4 is encoding in the background (--defer-clip).");
  const keepFrames = args.flags?.["keep-frames"] === true;
  if (dropFrames(folder, { keepFrames, deferred: Boolean(state.encodePid) }))
    log("Removed the raw frames (clip.mp4 holds the take; --keep-frames keeps them).");
  if (verdict.message) log(verdict.message);
  return verdict.code;
}

/** Record one shell command into the folder's events.json. Run it after start and before stop. */
async function terminal(_host: DaemonHost, args: Args): Promise<number> {
  const command = typeof args.flags?.run === "string" ? args.flags.run : "";
  if (!command) throw new Error('Usage: graft record terminal --out <dir> --run "<command>"');
  const out = typeof args.flags?.out === "string" ? args.flags.out : undefined;
  let folder: string;
  try {
    folder = out ? defaultFolder(out) : stopTarget(undefined);
  } catch {
    throw new Error('Usage: graft record terminal --out <dir> --run "<command>"');
  }
  mkdirSync(folder, { recursive: true });
  const { code, cast } = await runTerminal(command);
  await writeEvents(folder, attachTerminal(readRecording(folder), cast));
  log(`Recorded the terminal into ${folder} (${cast.events.length} event(s), exit ${code}).`);
  return code;
}

/** `graft record`: start/stop/terminal are ours; gif/video/trace stay the browserkit command's. */
export function recordCommand(original: Command | undefined, host: DaemonHost): Command {
  return {
    name: "record",
    group: original?.group ?? "Browser",
    summary: "record the real Chrome window or screen into a raw video + events folder",
    help: `Usage: graft record start [--window chrome|--screen|--tabs] [--out <dir>] [--fps 30] [--chat <id>] [--no-mouse] [--browser <name>] [--display :N]
       graft record stop [--out <dir>] [--chat <id>] [--defer-clip] [--allow-stutter] [--keep-frames]
       graft record terminal --out <dir> --run "<command>"
       graft record gif|video|trace …   (the original screen recordings)

start captures the real window (x11grab on Linux, avfoundation on macOS, gdigrab on
Windows) into a folder with frames, clip.mp4 and events.json. clip.startedAt is the clip
clock's t=0 (epoch ms of the first frame); event t is ms from there and at is epoch ms.
--tabs records every tab a session drives, including one opened mid-run, and stop writes
one clip per tab in clips[] (each with its own startedAt); the top clip stays the recording.
Scoped recording is the recommended default: pass the same --chat <session> to start and
stop so the clip, the takes and events.json describe only that session's work. Without
--chat, stop reads every session's trace lines into one log, which mixes parallel agents
together; use that only when you really mean every session.
stop writes events.json: clip size, fps, start time and duration, plus any terminal cast.
Stop also logs each click, type, press, scroll, navigate and tab-switch Graft did while
recording, from the session trace lines inside the clip window (--chat <session> reads
only that session; without one, every session's lines count), each with t/tMs in ms from
clip.startedAt and at in epoch ms. Metadata only: kind, tab, times, box/point/scroll,
origin+path URL and safe element role/name — never typed values, cookies, auth headers,
tokens or query strings. events[] is empty only when no actions fell inside the clip or
the trace could not be read, and the note in events.json then says why; an editor must
not invent actions that are not in the file.
terminal records a command and its output into that folder's events.json. Run it after
start and before stop.
stop refuses (exit 1) a take where ffmpeg dropped or duplicated over 0.5% of frames;
--allow-stutter keeps it with a warning, for quick review clips on a busy machine. Either way
events.json's stutter field says why. Once clip.mp4 is written the raw frames are removed
(--keep-frames keeps them); --defer-clip returns at once on long takes and keeps them.
--no-mouse keeps the OS pointer out of the frames (only Graft's cursor is on camera).
--browser picks one connected Chrome profile; stop follows the one start used. --display
overrides DISPLAY for capture, xdotool and xwininfo on Linux.`,
    run: async (args: Args) => {
      const action = args.positional[0];
      useRecordingBrowser(args, host.browser);
      if (action === "start") return start(host, args);
      if (action === "stop") return stop(host, args);
      if (action === "terminal") return terminal(host, args);
      if (original) return original.run({ ...args, positional: args.positional.slice(1) });
      throw new Error("Usage: graft record start|stop|terminal|gif|video|trace");
    },
  };
}
