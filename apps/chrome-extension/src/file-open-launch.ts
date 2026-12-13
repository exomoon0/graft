import { z } from "zod";
import type { UiClient } from "./ui-client-core.js";

// A file link in the chat transcript (or a diff's Open button) asks the local daemon to open the
// file in the user's native editor/viewer. The diff excerpt fields still arrive from the UI but
// have no native meaning, so they are accepted and ignored.
const Detail = z
  .object({
    path: z.string().min(1).max(4096),
    original: z.string().max(1_048_576).optional(),
    modified: z.string().max(1_048_576).optional(),
    label: z.string().max(100).optional(),
    line: z.number().int().positive().optional(),
  })
  .strict();

export function installFileOpenLinks(chatId: string, getClient: () => UiClient | undefined): void {
  window.addEventListener("graft.open-file", (event) => {
    if (!(event instanceof CustomEvent)) return;
    const detail = Detail.safeParse(event.detail);
    if (!detail.success) return;
    void openFileInNativeEditor(chatId, getClient, detail.data.path).catch((error: unknown) => {
      window.alert(
        error instanceof Error ? error.message : "Could not open the file in your editor.",
      );
    });
  });
}

export async function openFileInNativeEditor(
  chatId: string,
  getClient: () => UiClient | undefined,
  path: string,
): Promise<void> {
  const client = getClient();
  if (!client) throw new Error("Graft is not connected, so the file cannot be opened.");
  const requestId = crypto.randomUUID();
  const after = client.send({
    kind: "command",
    requestId,
    operation: "workspace.open",
    payload: { chatId, path },
  });
  const response = await client.waitFor(
    (message) =>
      (message.kind === "command.completed" || message.kind === "command.failed") &&
      message.requestId === requestId,
    after,
  );
  if (response.kind === "command.failed") throw new Error(response.message);
  if (response.kind !== "command.completed" || response.result.kind !== "workspace.opened")
    throw new Error("Invalid file-open response.");
}
