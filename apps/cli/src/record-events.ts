// The recording log. Every folder Graft records gets an events.json: the clip's metadata, and the
// things Graft did while it recorded, on the same clock as the clip. An editor reads this to zoom
// and place the cursor honestly: it never invents an action that is not in this file.
// Times are milliseconds from the clip's t=0 (the first captured frame), `at` is the wall clock
// (epoch ms) for correlating with a run trace, and points are page CSS px unless named `window`.

export type VideoEventKind =
  "click" | "type" | "press" | "scroll" | "navigate" | "tab-switch" | "beat";

export type Point = { x: number; y: number };

/** An element's bounds. Page CSS px on `box`, captured-window px on `windowBox`. */
export type Box = { x: number; y: number; width: number; height: number };

/**
 * The one beat vocabulary. The first ten are emitted by
 * Graft itself while a recording is armed (the beat bus); the rest are director tags.
 */
export const STORY_BEATS = [
  "summon",
  "key",
  "send",
  "teach",
  "learned",
  "receipt",
  "handoff",
  "resume",
  "sound",
  "provenance",
] as const;
export const DIRECTOR_BEATS = [
  "prompt",
  "compile",
  "result",
  "terminal",
  "watch",
  "boost",
] as const;
export type StoryBeat = (typeof STORY_BEATS)[number];
/** A beat tag on an event: what part of the story it carries. */
export type Beat = StoryBeat | (typeof DIRECTOR_BEATS)[number];
const BEAT_SET: ReadonlySet<string> = new Set<string>([...STORY_BEATS, ...DIRECTOR_BEATS]);
export const isBeat = (value: unknown): value is Beat =>
  typeof value === "string" && BEAT_SET.has(value);

/** One thing Graft did. `page` is viewport CSS px; `window` is px in the captured window image. */
export type VideoEvent = {
  id: string;
  kind: VideoEventKind;
  /** ms from clip t=0. Drives playback; the editor may only zoom at these times. */
  t: number;
  /** Same clip-relative ms as `t` (the name editors/tests ask for); always equal to `t`. */
  tMs: number;
  /** epoch ms at which the action happened (trace clock), for auditing t. */
  at: number;
  tabId?: number;
  page?: Point;
  window?: Point;
  /**
   * Safe metadata label only: a non-sensitive element label, an allowlisted key name
   * (press), scroll direction, or tab title. Never a typed value, form value, cookie,
   * auth header or token — collectors drop secret-shaped text whole.
   */
  text?: string;
  /** Destination origin + path for navigate events (query/fragment/userinfo dropped). */
  url?: string;
  /** Acted element's role/name where non-sensitive (never a typed value). */
  role?: string;
  name?: string;
  scroll?: Point;
  /** The acted element's bounds in page CSS px, when the trace had them. */
  box?: Box;
  /** The same bounds in captured-window px, when the window was calibrated. */
  windowBox?: Box;
  beat?: Beat;
  /** `sound` beats: which of Graft's sounds fired (even when muted). */
  cue?: string;
  /** `teach` beats: the TeachPill count. */
  count?: number;
  /** `provenance` beats: the JSON path the page value came from (page.why). */
  jsonPath?: string;
  /** Who acted: unset is Graft; "director" is a scripted stand-in for a person. */
  actor?: "director";
};

export type ClipMeta = {
  file: string;
  source: "window" | "screen" | "tabs";
  width: number;
  height: number;
  fps: number;
  /** epoch ms of the clip's first frame (its t=0). */
  startedAt: number;
  durationMs: number;
  frames: number;
  tabId?: number;
  /** Device pixel ratio of the capture, when known. `width` = `logicalWidth` × `dpr`. */
  dpr?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  /** Frames ffmpeg dropped / duplicated to hold the constant rate (from -progress). */
  dropped?: number;
  dup?: number;
  /** false when an infobar or bubble stole viewport height during the take. */
  clean?: boolean;
  /** Settings the take ran under (recorded so no demo-only tuning goes unseen). */
  settings?: Record<string, string | number | boolean>;
};

/** Largest dup+drop share of frames an honest take may carry. */
export const MAX_DUP_DROP = 0.005;
export const dupDropShare = (clip: Pick<ClipMeta, "frames" | "dropped" | "dup">): number =>
  ((clip.dropped ?? 0) + (clip.dup ?? 0)) / Math.max(1, clip.frames);

/** One chunk of a terminal cast. `t` is ms on the clip clock. `in` is the command. */
export type TerminalEvent = { t: number; kind: "in" | "out" | "err"; text: string };

/** Asciinema-style capture of one command, written as events.json `terminal`. */
export type TerminalCast = {
  version: 1;
  command: string;
  startedAt: number;
  events: TerminalEvent[];
};

export type RecordingEvents = {
  version: 1;
  recorder: "graft";
  /** `t` is ms from the recording clip's t=0 (`clip.startedAt`); frames use the same origin. */
  clock: "clip";
  clip: ClipMeta;
  /** With --tabs there is one clip per recorded tab, each with its own `startedAt`. `clip`
   * stays the recording clip, so `clip.startedAt` remains the t=0 `t` and terminal times
   * are measured from; convert a per-tab time as `at - clip.startedAt`. */
  clips?: ClipMeta[];
  /** Action events on the clip clock, collected at stop from the session trace the
   * recording opted into (--chat <session>, else every session's trace lines inside the
   * clip window) plus any film beats. Metadata only; empty only when genuinely no actions
   * ran, and `note` then says so — an editor must never invent actions not listed here. */
  events: VideoEvent[];
  /** A terminal session recorded beside the tab. The kit draws it as a pane. */
  terminal?: TerminalCast;
  /** Set when the action list is incomplete (no trace was reachable at stop time). */
  note?: string;
  /** Set when the take stutters past the limit: why it was refused (or kept with --allow-stutter). */
  stutter?: string;
};

/**
 * One clip per tab, in the order each tab first appears. A tab opened mid-run is its own clip
 * on the same clock as the recording, so an editor can show it beside the first.
 */
export function tabClips(
  events: VideoEvent[],
  recording: ClipMeta,
  extraTabIds: number[] = [],
  takes: ReadonlyMap<
    number,
    Pick<ClipMeta, "file" | "width" | "height" | "startedAt" | "durationMs" | "frames">
  > = new Map(),
): ClipMeta[] {
  const ids: number[] = [];
  const add = (id: number | undefined) => {
    if (id === undefined || ids.includes(id)) return;
    ids.push(id);
  };
  for (const event of events) add(event.tabId);
  for (const id of extraTabIds) add(id);
  for (const id of takes.keys()) add(id);
  return ids.map((tabId) => {
    const take = takes.get(tabId);
    // A take copied into the folder carries its own size, start and length; without one (Chrome
    // was gone, or the tab recorded nothing) the clip keeps the recording's clock.
    if (!take) return { ...recording, file: `takes/${tabId}.webm`, source: "tabs", tabId };
    return {
      ...recording,
      ...take,
      startedAt: take.startedAt || recording.startedAt,
      source: "tabs",
      tabId,
    };
  });
}

/**
 * The invariant every written log keeps: events ordered by clip time (`t`, then epoch `at`
 * for ties, preserving trace order within one millisecond), non-negative rounded times, and
 * sequential ids. Events without finite times are dropped rather than written with NaN.
 */
export function normalizeVideoEvents(events: readonly VideoEvent[]): VideoEvent[] {
  return events
    .filter((event) => Number.isFinite(event.t) && Number.isFinite(event.at))
    .map((event) => {
      const t = Math.max(0, Math.round(event.t));
      return { ...event, t, tMs: t, at: Math.round(event.at) };
    })
    .sort((a, b) => a.t - b.t || a.at - b.at)
    .map((event, i) => ({ ...event, id: `e${i + 1}` }));
}

/** Write events.json atomically so a reader never sees a half-written log. */
export async function writeEvents(
  folder: string,
  events: RecordingEvents,
  write: (path: string, data: string) => Promise<void> = async (path, data) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, data, "utf8");
  },
  rename: (from: string, to: string) => Promise<void> = async (from, to) => {
    const { rename: fsRename } = await import("node:fs/promises");
    await fsRename(from, to);
  },
): Promise<string> {
  const { join } = await import("node:path");
  const target = join(folder, "events.json");
  const temp = join(folder, ".events.json.tmp");
  const terminal = events.terminal
    ? {
        ...events.terminal,
        events: events.terminal.events
          .filter((event) => Number.isFinite(event.t))
          .sort((a, b) => a.t - b.t)
          .map((event) => ({ ...event, t: Math.max(0, Math.round(event.t)) })),
      }
    : undefined;
  const normalized: RecordingEvents = {
    ...events,
    events: normalizeVideoEvents(events.events),
    ...(terminal ? { terminal } : {}),
  };
  await write(temp, JSON.stringify(normalized, null, 2) + "\n");
  await rename(temp, target);
  return target;
}

/**
 * A trace action as Graft's engine emits it (subset of the trace schema we need).
 * Extra fields a trace may carry (typed text, cookies, headers, evidence) are not read:
 * only the allowlisted metadata below can reach events.json, and text is scrubbed again
 * at collection time so a hand-written trace cannot smuggle a secret into the log.
 */
export type TraceAction = {
  /** `kind` spelling (chat-trace actions) or `op` spelling (session-trace metadata). */
  kind?: string;
  op?: string;
  tabId?: number;
  tStart: number;
  tEnd?: number;
  box?: Box;
  point?: { x: number; y: number };
  text?: string;
  url?: string;
  /** Safe element label / key name where the source already scrubbed typed values. */
  label?: string;
  role?: string;
  name?: string;
  sensitive?: boolean;
  scroll?: {
    x?: number;
    y?: number;
    direction?: string;
    amount?: number;
    before?: number;
    after?: number;
  };
  failed?: boolean;
  /** `film` actions (the beat bus): the story beat, its cue, count or JSON path. */
  beat?: string;
  cue?: string;
  count?: number;
  jsonPath?: string;
  actor?: "director";
};
export type Trace = {
  chatId?: string;
  trace: { at?: string; actions?: TraceAction[] }[];
};

const NAV = new Set(["navigate", "openTab", "goto", "back", "forward", "reload"]);
const CLICK = new Set(["click", "hold", "pointer", "dblclick", "tap", "check", "uncheck"]);
const TYPE = new Set(["fill", "paste", "type", "insertText"]);
const KEYS = new Set(["press", "keys"]);

type LooseEvent = { [K in keyof VideoEvent]?: VideoEvent[K] | undefined };
const clip = (t: number, at: number, kind: VideoEventKind, patch: LooseEvent = {}): VideoEvent => {
  const rel = Math.max(0, Math.round(t));
  return {
    id: `e${rel}-${kind}`,
    kind,
    t: rel,
    tMs: rel,
    at: Math.round(at),
    ...patch,
  } as VideoEvent;
};

// --- Secret scrubbing: metadata only ------------------------------------------
// A recording's events.json is shareable raw footage, so field values never reach it:
// typed text (fill/type), key sequences, cookies, auth headers and tokens are dropped
// whole rather than redacted in place (a redacted placeholder still proves a value ran).

const SENSITIVE_TEXT =
  /password|passcode|one[- ]?time|\botp\b|verification code|security code|secret|token|cookie|auth|credential|api[- ]?key|private[- ]?key|cvv/i;
const SECRET_SHAPE =
  /eyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:bearer|basic)\s+[\w~+/.=-]{8,}|\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA|AIza)[\w-]{12,}|(?:password|passwd|pwd|secret|token|api[-_]?key|cookie|authorization)\s*[:=]\s*\S+/i;

/** A safe metadata string (element label/key name/tab title), or undefined to drop it whole. */
export function safeEventText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text || SENSITIVE_TEXT.test(text) || SECRET_SHAPE.test(text)) return undefined;
  return text;
}

/** Origin + path only: query, fragment and userinfo (all token-shaped) go. */
export function safeEventUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    return `${parsed.origin}${parsed.pathname}`.slice(0, 2048);
  } catch {
    return safeEventText(raw.trim().split("#")[0]?.split("?")[0]);
  }
}

const SAFE_KEYS = new Set([
  "enter",
  "tab",
  "escape",
  "esc",
  "backspace",
  "delete",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
  " ",
  "space",
  "spacebar",
]);

/** An allowlisted key name (press metadata); a typed character sequence returns undefined. */
export function safeKeyName(raw: unknown): string | undefined {
  const text = safeEventText(raw);
  if (!text) return undefined;
  if (SAFE_KEYS.has(text.trim().toLowerCase())) return text.trim();
  if (/^f(?:[1-9]|1[0-2])$/i.test(text.trim())) return text.trim().toUpperCase();
  return undefined;
}

function pointOf(a: TraceAction): Point | undefined {
  return (
    a.point ?? (a.box ? { x: a.box.x + a.box.width / 2, y: a.box.y + a.box.height / 2 } : undefined)
  );
}

function kindOf(kind: string): VideoEventKind | undefined {
  if (NAV.has(kind)) return "navigate";
  if (CLICK.has(kind)) return "click";
  if (TYPE.has(kind)) return "type";
  if (KEYS.has(kind)) return "press";
  if (kind === "scroll") return "scroll";
  if (kind === "tab-switch" || kind === "switchTab" || kind === "selectTab") return "tab-switch";
  return undefined;
}

/** Scrubbed metadata parts of one action; sensitive actions carry none of them. */
type SafeParts = {
  url?: string | undefined;
  role?: string | undefined;
  name?: string | undefined;
  label?: string | undefined;
  key?: string | undefined;
  direction?: string | undefined;
  rawText?: string | undefined;
};

function safeParts(a: TraceAction): SafeParts {
  if (a.sensitive) return {};
  return {
    url: safeEventUrl(a.url),
    role: safeEventText(a.role),
    name: safeEventText(a.name),
    label: safeEventText(a.label),
    key: safeKeyName(a.text ?? a.label),
    direction: safeEventText(a.scroll?.direction),
    rawText: safeEventText(a.text),
  };
}

/**
 * The event's `text` slot per kind, from pre-scrubbed parts: navigate → origin+path;
 * press → allowlisted key; scroll → direction; type → safe label/name only (never the
 * typed value); click/tab-switch → label/name/scrubbed trace text.
 */
const TEXT_BY_KIND: Record<VideoEventKind, (p: SafeParts) => string | undefined> = {
  navigate: (p) => p.url ?? p.label ?? p.rawText,
  press: (p) => p.key,
  scroll: (p) => p.direction,
  type: (p) => p.label ?? p.name,
  click: (p) => p.label ?? p.name ?? p.rawText,
  "tab-switch": (p) => p.label ?? p.name ?? p.rawText,
  beat: (p) => p.label ?? p.rawText,
};

function eventPatch(
  a: TraceAction,
  kind: VideoEventKind,
  point: Point | undefined,
  win: (p: Point) => Point | undefined,
  winBox: (b: Box) => Box | undefined,
  parts: SafeParts,
): LooseEvent {
  const patch: LooseEvent = { text: TEXT_BY_KIND[kind](parts) };
  if (point) Object.assign(patch, { page: point, window: win(point) });
  if (kind === "scroll") patch.scroll = { x: a.scroll?.x ?? 0, y: a.scroll?.y ?? 0 };
  if (kind === "navigate" && parts.url) patch.url = parts.url;
  if (parts.role) patch.role = parts.role;
  if (parts.name) patch.name = parts.name;
  if (a.box) Object.assign(patch, { box: { ...a.box }, windowBox: winBox(a.box) });
  return patch;
}

function oneEvent(
  a: TraceAction,
  t: number,
  common: { at: number; tabId?: number },
  point: Point | undefined,
  win: (p: Point) => Point | undefined,
  winBox: (b: Box) => Box | undefined,
): VideoEvent | undefined {
  const kind = kindOf(a.kind || a.op || "");
  if (!kind) return undefined;
  if (kind === "scroll" && !a.scroll && !point) return undefined;
  return clip(t, common.at, kind, {
    ...common,
    ...eventPatch(a, kind, point, win, winBox, safeParts(a)),
  });
}

/** A beat-bus action: Graft's own UI said a story beat happened, with its text and box. */
function filmEvent(
  a: TraceAction,
  t: number,
  common: { at: number; tabId?: number },
  winBox: (b: Box) => Box | undefined,
): VideoEvent | undefined {
  if (!isBeat(a.beat)) return undefined;
  const text = a.sensitive ? undefined : safeEventText(a.text ?? a.label);
  const cue = safeEventText(a.cue);
  return clip(t, common.at, "beat", {
    ...common,
    beat: a.beat,
    ...(text ? { text } : {}),
    ...(cue ? { cue } : {}),
    ...(a.count === undefined ? {} : { count: a.count }),
    ...(a.jsonPath ? { jsonPath: a.jsonPath.slice(0, 200) } : {}),
    ...(a.actor ? { actor: a.actor } : {}),
    ...(a.box ? { box: { ...a.box }, windowBox: winBox(a.box) } : {}),
  });
}

/** Clip-local DPR facts from a physical frame size and a known device pixel ratio. */
export function clipScale(
  size: { width: number; height: number },
  dpr: number | undefined,
): Pick<ClipMeta, "dpr" | "logicalWidth" | "logicalHeight"> {
  if (!dpr || !Number.isFinite(dpr) || dpr <= 0 || !size.width || !size.height) return {};
  return {
    dpr,
    logicalWidth: Math.round(size.width / dpr),
    logicalHeight: Math.round(size.height / dpr),
  };
}

/**
 * Turn Graft's timed trace into honest events. `t0` is the clip's wall-clock start, so every event
 * lands on the clip's clock. `windowOffset`/`scale` place page coordinates into window-space when
 * a window capture was calibrated; page coordinates are kept either way.
 */
export function eventsFromTrace(
  trace: Trace,
  t0: number,
  options: { windowOffset?: Point; scale?: number } = {},
): VideoEvent[] {
  const scale = options.scale ?? 1;
  const off = options.windowOffset;
  const win = (p: Point): Point | undefined =>
    off ? { x: Math.round(off.x + p.x * scale), y: Math.round(off.y + p.y * scale) } : undefined;
  const winBox = (b: Box): Box | undefined => {
    const o = win(b);
    return o
      ? { ...o, width: Math.round(b.width * scale), height: Math.round(b.height * scale) }
      : undefined;
  };
  const out: VideoEvent[] = [];
  for (const a of trace.trace.flatMap((step) => step.actions ?? [])) {
    // Failed, before the first frame, or without a usable time: not in the clip, never invented.
    if (a.failed || !Number.isFinite(a.tStart) || a.tStart < t0) continue;
    const common = { at: a.tStart, ...(a.tabId === undefined ? {} : { tabId: a.tabId }) };
    const event =
      a.kind === "film"
        ? filmEvent(a, a.tStart - t0, common, winBox)
        : oneEvent(a, a.tStart - t0, common, pointOf(a), win, winBox);
    if (event) out.push(event);
  }
  // Stable by clip time, then epoch time: actions sharing a millisecond keep trace order.
  return normalizeVideoEvents(out);
}

/** One session-trace line's action metadata (the `graft trace` file shape, loosened). */
export type TraceRecordLike = {
  ts: string;
  tabId?: number | null;
  op?: string;
  durationMs?: number;
  ok?: boolean;
  actionsCompleted?: boolean | null;
  url?: string | null;
  actions?: readonly TraceAction[];
};

/** A film-bus beat as the relay returns it (unknown fields are ignored, times loosely typed). */
export type FilmBeatLike = {
  beat?: string;
  at?: number;
  tStart?: number;
  ts?: string | number;
  tabId?: number;
  text?: string;
  cue?: string;
  count?: number;
  jsonPath?: string;
  box?: Box;
};

function windowFns(options: { windowOffset?: Point | undefined; scale?: number | undefined }): {
  win: (p: Point) => Point | undefined;
  winBox: (b: Box) => Box | undefined;
} {
  const scale = options.scale ?? 1;
  const off = options.windowOffset;
  const win = (p: Point): Point | undefined =>
    off ? { x: Math.round(off.x + p.x * scale), y: Math.round(off.y + p.y * scale) } : undefined;
  const winBox = (b: Box): Box | undefined => {
    const o = win(b);
    return o
      ? { ...o, width: Math.round(b.width * scale), height: Math.round(b.height * scale) }
      : undefined;
  };
  return { win, winBox };
}

function traceActionEvent(
  a: TraceAction,
  t0: number,
  win: (p: Point) => Point | undefined,
  winBox: (b: Box) => Box | undefined,
): VideoEvent | undefined {
  if (a.failed || !Number.isFinite(a.tStart) || a.tStart < t0) return undefined;
  const common = { at: a.tStart, ...(a.tabId === undefined ? {} : { tabId: a.tabId }) };
  return a.kind === "film" || a.op === "film"
    ? filmEvent({ ...a, kind: "film" }, a.tStart - t0, common, winBox)
    : oneEvent(a, a.tStart - t0, common, pointOf(a), win, winBox);
}

/**
 * Turn session-trace lines (`graft trace` records inside the clip window) into events on
 * the clip clock. Per-action metadata is the main path; a line with no actions but an
 * origin+path URL falls back to one navigate at its derived start (ts - durationMs),
 * which is the only honest time that line carries. Failed lines contribute nothing.
 */
type WinFns = ReturnType<typeof windowFns>;

function recordActionEvents(record: TraceRecordLike, t0: number, fns: WinFns): VideoEvent[] {
  const out: VideoEvent[] = [];
  for (const a of record.actions ?? []) {
    const event = traceActionEvent(
      a.kind ? a : { ...a, kind: a.op ?? "" },
      t0,
      fns.win,
      fns.winBox,
    );
    if (event) out.push(event);
  }
  return out;
}

/** The no-actions fallback: one navigate at the line's derived start (ts - durationMs). */
function fallbackNavigate(record: TraceRecordLike, t0: number): VideoEvent | undefined {
  if (record.ok === false) return undefined;
  const url = safeEventUrl(record.url ?? undefined);
  const ts = Date.parse(record.ts);
  if (!url || !Number.isFinite(ts) || ts < t0) return undefined;
  const at = Math.max(t0, ts - Math.max(0, record.durationMs ?? 0));
  return clip(at - t0, at, "navigate", {
    url,
    text: url,
    ...(typeof record.tabId === "number" ? { tabId: record.tabId } : {}),
  });
}

export function eventsFromTraceRecords(
  records: readonly TraceRecordLike[],
  t0: number,
  options: { windowOffset?: Point | undefined; scale?: number | undefined } = {},
): VideoEvent[] {
  const fns = windowFns(options);
  const out: VideoEvent[] = [];
  for (const record of records) {
    const events = recordActionEvents(record, t0, fns);
    if (events.length) out.push(...events);
    else {
      const fallback = fallbackNavigate(record, t0);
      if (fallback) out.push(fallback);
    }
  }
  return normalizeVideoEvents(out);
}

function beatTime(beat: FilmBeatLike): number {
  if (typeof beat.at === "number") return beat.at;
  if (typeof beat.tStart === "number") return beat.tStart;
  if (typeof beat.ts === "number") return beat.ts;
  return typeof beat.ts === "string" ? Date.parse(beat.ts) : Number.NaN;
}

function beatEvent(beat: FilmBeatLike, at: number, t0: number): VideoEvent | undefined {
  return filmEvent(
    {
      kind: "film",
      tStart: at,
      ...(beat.beat !== undefined ? { beat: beat.beat } : {}),
      ...(beat.tabId !== undefined ? { tabId: beat.tabId } : {}),
      ...(beat.text !== undefined ? { text: beat.text } : {}),
      ...(beat.cue !== undefined ? { cue: beat.cue } : {}),
      ...(beat.count !== undefined ? { count: beat.count } : {}),
      ...(beat.jsonPath !== undefined ? { jsonPath: beat.jsonPath } : {}),
      ...(beat.box !== undefined ? { box: beat.box } : {}),
    },
    at - t0,
    { at, ...(beat.tabId === undefined ? {} : { tabId: beat.tabId }) },
    () => undefined,
  );
}

/** Film-bus beats with a usable time become `beat` events; timeless beats are skipped. */
export function eventsFromFilmBeats(beats: readonly FilmBeatLike[], t0: number): VideoEvent[] {
  const out: VideoEvent[] = [];
  for (const beat of beats) {
    const at = beatTime(beat);
    if (!Number.isFinite(at) || at < t0) continue;
    const event = beatEvent(beat, at, t0);
    if (event) out.push(event);
  }
  return normalizeVideoEvents(out);
}

/**
 * The stop-time collector: merge every opted-in source inside the clip window
 * (chat/session trace, session-trace lines, film beats), dedupe identical actions
 * (kind+epoch+tab+label/url reported twice by overlapping sources), then normalize
 * onto the clip clock ordered with sequential ids. Metadata only — see safeEventText.
 */
export function collectRecordEvents(input: {
  /** Clip t=0 (epoch ms of the first frame). */
  t0: number;
  trace?: Trace;
  records?: readonly TraceRecordLike[];
  beats?: readonly FilmBeatLike[];
  windowOffset?: Point;
  scale?: number;
}): VideoEvent[] {
  const options = {
    ...(input.windowOffset !== undefined ? { windowOffset: input.windowOffset } : {}),
    ...(input.scale !== undefined ? { scale: input.scale } : {}),
  };
  const merged: VideoEvent[] = [
    ...(input.trace ? eventsFromTrace(input.trace, input.t0, options) : []),
    ...(input.records ? eventsFromTraceRecords(input.records, input.t0, options) : []),
    ...(input.beats ? eventsFromFilmBeats(input.beats, input.t0) : []),
  ];
  const seen = new Set<string>();
  const deduped = merged.filter((event) => {
    const key = [
      event.kind,
      event.at,
      event.tabId ?? "",
      event.text ?? "",
      event.url ?? "",
      event.beat ?? "",
    ].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return normalizeVideoEvents(deduped);
}
