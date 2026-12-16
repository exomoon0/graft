// Trigger pattern matching, shared by the store, the dispatcher and tests.
import { PATTERN_LIMIT, boundedTest, validatePattern } from "./bounded-regex.js";
//
// A --match pattern is one of three shapes, tried in this order:
//   re:<regex>   a regular expression, tested against the event's subject
//   <glob>       contains `*`: an anchored glob (`*` matches any run, including empty)
//   <text>       anything else: a plain substring (case-sensitive)
// Subjects per kind: url -> the page URL; dom -> observed text plus added-element selectors
// (an inserted empty `<div class="hit">` changes no text, so the selector is half the subject);
// ws -> the socket URL plus a bounded payload preview; download -> filename (URL when none).

export const TRIGGER_KINDS = ["url", "dom", "ws", "download"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export interface TriggerRecord {
  id: string;
  on: TriggerKind;
  match: string;
  run?: string;
  webhook?: string;
  createdAt: string;
}

/** One browser/docs event a trigger can reflex on. Only these fields ever reach a webhook. */
export interface TriggerEvent {
  kind: TriggerKind;
  url?: string;
  text?: string;
  selector?: string;
  payload?: string;
  filename?: string;
  mimeType?: string;
  tabId?: number;
}

const MAX_PATTERN_CHARS = PATTERN_LIMIT;
const MAX_SUBJECT_CHARS = 4096;
const compiled = new Map<string, RegExp>();

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Validate a --match pattern and return its trimmed form. Throws with the reason. */
export function validateTriggerPattern(pattern: string | undefined): string {
  const value = (pattern ?? "").trim();
  if (!value) throw new Error("A trigger needs a non-empty --match pattern.");
  if (value.length > MAX_PATTERN_CHARS)
    throw new Error(`The --match pattern is too long (at most ${MAX_PATTERN_CHARS} characters).`);
  compilePattern(value);
  return value;
}

function compilePattern(pattern: string): RegExp {
  const cached = compiled.get(pattern);
  if (cached) return cached;
  let regex: RegExp;
  if (pattern.startsWith("re:")) {
    const source = pattern.slice(3);
    try {
      validatePattern(source, { label: "The --match" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`The --match regex does not compile: ${message}`, { cause: error });
    }
    regex = new RegExp(source);
  } else if (pattern.includes("*")) {
    regex = new RegExp(`^${pattern.split("*").map(escapeRegExp).join(".*")}$`);
  } else {
    regex = new RegExp(escapeRegExp(pattern));
  }
  if (compiled.size >= 256) compiled.clear();
  compiled.set(pattern, regex);
  return regex;
}

/** Whether one pattern matches one subject string. An uncompilable stored regex never matches. */
export function patternMatches(pattern: string, subject: string): boolean {
  try {
    if (pattern.startsWith("re:")) {
      const source = pattern.slice(3);
      validatePattern(source, { label: "The --match" });
      return boundedTest(source, subject, { label: "The --match" });
    }
    return compilePattern(pattern).test(subject);
  } catch {
    return false;
  }
}

/** The string a trigger of this kind is tested against. */
export function eventSubject(event: TriggerEvent): string {
  switch (event.kind) {
    case "url":
      return (event.url ?? "").slice(0, MAX_SUBJECT_CHARS);
    case "dom":
      return [event.text, event.selector].filter(Boolean).join(" ").slice(0, MAX_SUBJECT_CHARS);
    case "ws":
      return [event.url, event.payload?.slice(0, 500)]
        .filter(Boolean)
        .join(" ")
        .slice(0, MAX_SUBJECT_CHARS);
    case "download":
      return (event.filename ?? event.url ?? "").slice(0, MAX_SUBJECT_CHARS);
  }
}

/** Whether an event fires this trigger: same kind, and the pattern matches its subject. */
export function matchesTrigger(
  trigger: Pick<TriggerRecord, "on" | "match">,
  event: TriggerEvent,
): boolean {
  return trigger.on === event.kind && patternMatches(trigger.match, eventSubject(event));
}

export function isTriggerKind(value: unknown): value is TriggerKind {
  return typeof value === "string" && (TRIGGER_KINDS as readonly string[]).includes(value);
}
