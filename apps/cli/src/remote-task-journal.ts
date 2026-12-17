// Durable client-side task journal for remote write handoffs. Every `graft tab send` records an
// intent before the remote request, a definitive result when the remote answers, and
// outcome-unknown when the socket drops or times out after the request may have reached the
// remote. Entries carry only ids, remote name and counts/status: no tokens, URLs, titles or note
// text. A retry of the same request id is answered by the remote receipt ledger, never by
// opening the same tabs twice.
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecretText } from "@graft/protocol";
import { dataDirectory } from "./client.js";

export type RemoteTaskPhase = "intent" | "result" | "outcome-unknown";

export interface RemoteTaskEvent {
  taskId: string;
  kind: "tab.send";
  phase: RemoteTaskPhase;
  remote: string;
  requestId: string;
  summary?: Record<string, number | boolean | string>;
  error?: string;
}

export interface RemoteTaskJournalEntry extends RemoteTaskEvent {
  version: 1;
  ts: string;
}

export function remoteTaskJournalPath(dataDir: string = dataDirectory()): string {
  return join(dataDir, "remote-task-journal.jsonl");
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecretText(message).replace(/\s+/g, " ").trim().slice(0, 300);
}

export async function appendRemoteTaskEvent(
  event: RemoteTaskEvent,
  dataDir: string = dataDirectory(),
): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const path = remoteTaskJournalPath(dataDir);
    const entry: RemoteTaskJournalEntry = {
      version: 1,
      ts: new Date().toISOString(),
      taskId: event.taskId,
      kind: event.kind,
      phase: event.phase,
      remote: event.remote,
      requestId: event.requestId,
      ...(event.summary
        ? {
            summary: Object.fromEntries(
              Object.entries(event.summary).map(([key, value]) => [
                key,
                typeof value === "string" ? scrubSecretText(value).slice(0, 120) : value,
              ]),
            ),
          }
        : {}),
      ...(event.error ? { error: cleanError(event.error) } : {}),
    };
    await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
  } catch {
    // A journal failure must never block the user's command or leak a secret.
  }
}

export async function readRemoteTaskJournal(
  limit = 100,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry[]> {
  let text: string;
  try {
    text = await readFile(remoteTaskJournalPath(dataDir), "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as RemoteTaskJournalEntry;
        return parsed && parsed.version === 1 ? [parsed] : [];
      } catch {
        return [];
      }
    })
    .slice(-Math.max(1, limit));
}
