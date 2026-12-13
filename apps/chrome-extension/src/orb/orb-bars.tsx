import { useEffect, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { ChatTranscript, formatSeconds, type TranscriptRow } from "@graft/ui";
import { InkDots } from "./orb-view-parts.js";

// The one box's folded and expanded faces. The working bar is one line: Graft's dot wave, the
// latest step (a tool call, a failed one it is recovering from, or a thinking line), Stop and ↗.
// Clicking it opens the same box in place on the live transcript, rendered exactly as the side
// panel renders it. A hand-off folds the bar into a compact ask, never the whole transcript.

/** 16px line icons, all on one 1.5px stroke so every control reads as one set. */
export const GLYPHS = {
  popOut: "M6 4.5h5.5V10M11.5 4.5 4.5 11.5",
  stop: "M5 5h6v6H5z",
  collapse: "M4 6 8 10l4-4",
  send: "M8 12.5v-9M4.5 7 8 3.5 11.5 7",
  add: "M8 3.5v9M3.5 8h9",
  copy: "M5.5 5.5V3.5h7v7h-2M3.5 5.5h7v7h-7z",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
} as const;

export function Glyph({ d, size = 14 }: { d: string; size?: number }): ReactElement {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function GlyphButton({
  label,
  glyph,
  onClick,
  className = "icon",
}: {
  label: string;
  glyph: keyof typeof GLYPHS;
  onClick(): void;
  className?: string;
}): ReactElement {
  return (
    <button
      type="button"
      className={className}
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <Glyph d={GLYPHS[glyph]} />
    </button>
  );
}

/** The single diagonal ↗: the chat, in the side panel beside this page. */
export function PopOut({ onClick }: { onClick(): void }): ReactElement {
  return (
    <GlyphButton label="Open in Side Panel" glyph="popOut" onClick={onClick} className="icon pop" />
  );
}

function useSeconds(startedAt: number | undefined, live: boolean): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined || !live) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, live]);
  if (startedAt === undefined) return undefined;
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

/** The bar's words: the latest step, on one line that never wraps. */
export function barText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The compact working bar. The whole bar opens the live transcript in place. */
export function WorkingBar({
  text,
  live,
  startedAt,
  onExpand,
  onStop,
  onPopOut,
}: {
  text: string;
  live: boolean;
  startedAt?: number | undefined;
  onExpand(): void;
  onStop(): void;
  onPopOut(): void;
}): ReactElement {
  const seconds = useSeconds(startedAt, live);
  const open = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onExpand();
  };
  return (
    <div
      className="isl-bar"
      role="button"
      tabIndex={0}
      aria-label="Show the live transcript"
      data-live={String(live)}
      onClick={onExpand}
      onKeyDown={open}
    >
      <InkDots live={live} />
      <span className="isl-bar-text">{barText(text)}</span>
      {seconds !== undefined && live ? (
        <span className="isl-bar-time">{formatSeconds(seconds)}</span>
      ) : null}
      {live ? <GlyphButton label="Stop" glyph="stop" onClick={onStop} /> : null}
      <PopOut onClick={onPopOut} />
    </div>
  );
}

/** What the hand-off asks: the ask, an optional answer field, I'm done and Skip. */
export interface HandoffAsk {
  text: string;
  field: boolean;
  confirm: string;
  placeholder: string;
}

/**
 * The prompt worth a line under the label, or null when the ask is generic (empty, or a
 * synonym of the label itself): a generic ask shows the one label alone, never "Waiting on
 * you" stacked over "Needs you". A specific ask keeps label + prompt.
 */
export function handoffPrompt(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (
    /^(waiting on you|needs you|graft needs you|graft needs you in this tab|needs your (input|attention|answer))\.?$/i.test(
      trimmed,
    )
  )
    return null;
  return trimmed;
}

/** Waiting on you: compact, never the whole transcript; folds back into the working bar. */
export function HandoffBar({
  ask,
  onDone,
  onSkip,
}: {
  ask: HandoffAsk;
  onDone(answer: string): void;
  onSkip(): void;
}): ReactElement {
  const [value, setValue] = useState("");
  const key = (event: KeyboardEvent<HTMLInputElement>): void => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") onDone(value.trim());
  };
  const prompt = handoffPrompt(ask.text);
  return (
    <section className="isl-handoff" role="status" aria-label="Graft needs you">
      <p className="isl-handoff-label">
        <InkDots />
        <span>Waiting on you</span>
      </p>
      {prompt && <p className="isl-handoff-text">{prompt}</p>}
      {ask.field ? (
        <input
          className="isl-handoff-field"
          type="text"
          aria-label="Type the answer"
          placeholder={ask.placeholder}
          value={value}
          autoFocus
          onChange={(event) => setValue(event.currentTarget.value)}
          onKeyDown={key}
        />
      ) : null}
      <div className="isl-handoff-row">
        <button type="button" className="isl-handoff-done" onClick={() => onDone(value.trim())}>
          {ask.confirm}
        </button>
        <button type="button" className="isl-quiet" onClick={onSkip}>
          Skip
        </button>
      </div>
    </section>
  );
}

/** The live transcript, opened in place: the side panel's own turns, tools and thinking. */
export function TranscriptPane({
  rows,
  running,
  onCollapse,
  onPopOut,
  children,
}: {
  rows: readonly TranscriptRow[];
  running: boolean;
  onCollapse(): void;
  onPopOut(): void;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="isl-transcript">
      {/* No title: the turn below already says Working · 15s, so this bar keeps only its controls. */}
      <div
        className="isl-transcript-head"
        role="group"
        aria-label={running ? "Working" : "Transcript"}
      >
        <GlyphButton label="Collapse" glyph="collapse" onClick={onCollapse} />
        <PopOut onClick={onPopOut} />
      </div>
      <div className="isl-transcript-body">
        <ChatTranscript rows={rows} running={running} actionsDisabled={running} />
      </div>
      {children}
    </div>
  );
}
