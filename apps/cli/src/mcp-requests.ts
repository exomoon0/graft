// MCP visibility for the unified HumanRequest lifecycle: list paused requests and drive the
// next step (open, takeover, handback, approve, deny, check) through the selected daemon.
import type { GraftClient } from "./client.js";

type Json = Record<string, unknown>;

export const GRAFT_REQUESTS_TOOL = {
  name: "graft_requests",
  description:
    "List or act on requests waiting on the user (the same HumanRequest id across approvals, attention, MCP events and /remote-view). Actions: list, check, open, takeover (human takes control), handback (human returns control), approve, deny.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "check", "open", "takeover", "handback", "approve", "deny"],
      },
      id: { type: "string", minLength: 1, maxLength: 64 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
} as const;

const REQUEST_ACTIONS = new Set(["open", "takeover", "handback", "approve", "deny", "check"]);

function requestArgs(args: Json): { action: string; id?: string } {
  const action = typeof args.action === "string" ? args.action : "list";
  const id = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
  if (action !== "list" && !REQUEST_ACTIONS.has(action))
    throw new Error(`Unknown graft_requests action ${action}.`);
  if (action !== "list" && action !== "open" && action !== "check" && !id)
    throw new Error(`graft_requests ${action} needs {id} from action "list".`);
  return { action, ...(id ? { id } : {}) };
}

async function listRequests(client: GraftClient): Promise<unknown> {
  const reply = await client.approvals({ action: "state" });
  if (reply.ok !== true) throw new Error(String(reply.error ?? "requests list failed"));
  return {
    ok: true,
    requests: Array.isArray(reply.entries)
      ? (reply.entries as Json[]).map((entry) => entry.request ?? entry)
      : [],
    entries: reply.entries ?? [],
    count: reply.count ?? 0,
  };
}

async function actOnRequest(
  client: GraftClient,
  action: "open" | "takeover" | "handback" | "approve" | "deny" | "check",
  id: string | undefined,
): Promise<unknown> {
  const reply = await client.approvals({ action, ...(id ? { id } : {}) });
  if (reply.ok !== true) throw new Error(String(reply.error ?? `graft_requests ${action} failed`));
  return reply.result ?? reply;
}

export async function graftRequestsCall(
  args: Json,
  graft: () => Promise<GraftClient>,
): Promise<unknown> {
  const { action, id } = requestArgs(args);
  const client = await graft();
  if (action === "list") return await listRequests(client);
  return await actOnRequest(
    client,
    action as "open" | "takeover" | "handback" | "approve" | "deny" | "check",
    id,
  );
}
