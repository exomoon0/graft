import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { graftDataDirectory } from "./directory.js";
import {
  isTriggerKind,
  validateTriggerPattern,
  type TriggerKind,
  type TriggerRecord,
} from "./trigger-match.js";

// Triggers persist in `<data dir>/triggers.json`: a plain JSON array, rewritten atomically.
// The dispatcher (trigger-dispatch.ts) reads the same file, so a trigger created here fires
// from any process that watches the browser's existing listeners.

export interface TriggerInput {
  on: TriggerKind;
  match: string;
  run?: string | undefined;
  webhook?: string | undefined;
}

const MAX_RUN_CHARS = 20_000;

export function triggersPath(dataDir: string = graftDataDirectory()): string {
  return join(dataDir, "triggers.json");
}
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The one action a record carries, or null when it has both or neither. */
function recordAction(record: Record<string, unknown>): { run?: string; webhook?: string } | null {
  const run = nonEmpty(record.run);
  const webhook = nonEmpty(record.webhook);
  if (run === webhook) return null;
  return run ? { run } : { webhook: webhook as string };
}

/** One stored record, or null when the value is not a trigger this build understands. */
export function parseTriggerRecord(value: unknown): TriggerRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = nonEmpty(record.id);
  const match = nonEmpty(record.match);
  const createdAt = nonEmpty(record.createdAt);
  const action = recordAction(record);
  if (!id || !isTriggerKind(record.on) || !match || !createdAt || !action) return null;
  return { id, on: record.on, match, ...action, createdAt };
}

/** Every stored trigger, in creation order ([] when none, or the file is unreadable). */
export async function loadTriggers(
  dataDir: string = graftDataDirectory(),
): Promise<TriggerRecord[]> {
  const text = await readFile(triggersPath(dataDir), "utf8").catch(() => "");
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseTriggerRecord)
      .filter((record): record is TriggerRecord => record !== null);
  } catch {
    return [];
  }
}

export async function saveTriggers(
  triggers: readonly TriggerRecord[],
  dataDir: string = graftDataDirectory(),
): Promise<void> {
  const path = triggersPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(triggers, null, 2)}\n`);
  await rename(temp, path);
}

function validWebhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("--webhook needs an http(s) URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("--webhook needs an http(s) URL.");
  return value;
}

/** The validated action fields: exactly one of --run / --webhook, bounded and well-formed. */
function validAction(input: TriggerInput): { run?: string; webhook?: string } {
  const run = input.run?.trim() ?? "";
  const webhook = input.webhook?.trim() ?? "";
  if (run && webhook) throw new Error("Give a trigger either --run or --webhook, not both.");
  if (!run && !webhook) throw new Error("A trigger needs --run <js> or --webhook <url>.");
  if (run.length > MAX_RUN_CHARS)
    throw new Error(`The --run code is too long (at most ${MAX_RUN_CHARS} characters).`);
  return run ? { run } : { webhook: validWebhookUrl(webhook) };
}

/** Validate and store one trigger. Exactly one of --run / --webhook decides what firing does. */
export async function createTrigger(
  input: TriggerInput,
  dataDir: string = graftDataDirectory(),
): Promise<TriggerRecord> {
  if (!isTriggerKind(input.on))
    throw new Error(`--on takes one of ${["url", "dom", "ws", "download"].join(", ")}.`);
  const record: TriggerRecord = {
    id: randomUUID(),
    on: input.on,
    match: validateTriggerPattern(input.match),
    ...validAction(input),
    createdAt: new Date().toISOString(),
  };
  await saveTriggers([...(await loadTriggers(dataDir)), record], dataDir);
  return record;
}

/** Remove one trigger by id. True when it was there. */
export async function deleteTrigger(
  id: string,
  dataDir: string = graftDataDirectory(),
): Promise<boolean> {
  const triggers = await loadTriggers(dataDir);
  const kept = triggers.filter((trigger) => trigger.id !== id);
  if (kept.length === triggers.length) return false;
  await saveTriggers(kept, dataDir);
  return true;
}
