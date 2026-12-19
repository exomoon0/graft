import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The durable log of routine firings and web notifications that `graft mcp` serves as MCP events. The daemon appends;
// any number of MCP servers read. Each record has a monotonic integer cursor, so a reader resumes
// exactly after the last event it saw, across restarts of either side.

export type GraftEventKind =
  "watcher" | "listener" | "webhook" | "handoff" | "handoff-completed" | "notification";

export interface GraftEventRecord {
  cursor: number;
  kind: GraftEventKind;
  routineId: string;
  site: string;
  title: string;
  value: unknown;
  firedAt: string;
  /** Routing metadata; never part of the client-facing event. */
  ownerPrincipal?: string;
  browserId?: string;
}

const KEEP = 2000;

export function eventLogPath(dataDirectory: string): string {
  return join(dataDirectory, "mcp-events.jsonl");
}

/** Every record in order; an unreadable or torn line is skipped. */
export async function readEventLog(dataDirectory: string): Promise<GraftEventRecord[]> {
  const text = await readFile(eventLogPath(dataDirectory), "utf8").catch(() => "");
  const records: GraftEventRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as GraftEventRecord;
      if (Number.isSafeInteger(record.cursor)) records.push(record);
    } catch {
      // A partial write at the tail is retried by nobody; skip it.
    }
  }
  return records;
}

let appending: Promise<unknown> = Promise.resolve();

/** Append one event with the next cursor. Appends from one process are serialised. */
export function appendEventLog(
  dataDirectory: string,
  event: Omit<GraftEventRecord, "cursor">,
): Promise<GraftEventRecord> {
  const next = appending.then(() => appendNow(dataDirectory, event));
  appending = next.catch(() => undefined);
  return next;
}

async function appendNow(
  dataDirectory: string,
  event: Omit<GraftEventRecord, "cursor">,
): Promise<GraftEventRecord> {
  await mkdir(dataDirectory, { recursive: true });
  const existing = await readEventLog(dataDirectory);
  const record = { cursor: (existing.at(-1)?.cursor ?? 0) + 1, ...event };
  if (existing.length >= KEEP * 2) {
    const kept = [...existing.slice(-KEEP), record].map((item) => JSON.stringify(item));
    const path = eventLogPath(dataDirectory);
    await writeFile(`${path}.tmp`, `${kept.join("\n")}\n`);
    await rename(`${path}.tmp`, path);
  } else await appendFile(eventLogPath(dataDirectory), `${JSON.stringify(record)}\n`);
  return record;
}
