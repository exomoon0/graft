import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { TRIGGER_KINDS, isTriggerKind, type TriggerRecord } from "./trigger-match.js";
import { createTrigger, deleteTrigger, loadTriggers } from "./trigger-store.js";
import type { DaemonHost } from "./host.js";

// `graft trigger create|list|delete`: instant, event-driven reflexes on the browser's existing
// listeners — url (tabs.onUpdated), dom (the page observer), ws (Network.webSocketFrameReceived)
// and download (downloads.onChanged). The store/dispatcher live in @graft/location; the running
// daemon's trigger bridge watches triggers.json, takes the extension's live events, and fires
// through the same dispatch: --run executes its JS in a browser cell, --webhook POSTs the matched
// event (bounded, reported).

function triggerLine(trigger: TriggerRecord): string {
  const action = trigger.run
    ? `run ${trigger.run.length} chars`
    : `webhook ${trigger.webhook ?? ""}`;
  return `${trigger.id}\t${trigger.on}\t${JSON.stringify(trigger.match)}\t${action}\t${trigger.createdAt}`;
}

const USAGE = `Usage: graft trigger create --on <${TRIGGER_KINDS.join("|")}> --match <pattern> (--run "<js>" | --webhook <url>) | list | delete <id>`;

function triggerFailure(reply: Record<string, unknown>, fallback: string): never {
  throw new Error(String(reply.error ?? fallback));
}

async function createFrom(args: Args, host?: DaemonHost): Promise<number> {
  const on = flag(args, "on");
  if (!on || !isTriggerKind(on)) throw new Error(USAGE);
  const run = flag(args, "run");
  const webhook = flag(args, "webhook");
  const input = {
    on,
    match: flag(args, "match") ?? "",
    ...(run ? { run } : {}),
    ...(webhook ? { webhook } : {}),
  };
  let record: TriggerRecord;
  if (host?.hasRemoteTarget()) {
    const reply = await (await host.connect()).triggers({ action: "create", ...input });
    if (reply.ok !== true) triggerFailure(reply, "trigger create failed");
    record = reply.trigger as TriggerRecord;
  } else {
    record = await createTrigger(input, dataDirectory());
  }
  process.stdout.write(`${has(args, "json") ? JSON.stringify(record) : triggerLine(record)}\n`);
  return 0;
}

async function listFrom(args: Args, host?: DaemonHost): Promise<number> {
  let triggers: TriggerRecord[];
  if (host?.hasRemoteTarget()) {
    const reply = await (await host.connect()).triggers({ action: "list" });
    if (reply.ok !== true) triggerFailure(reply, "trigger list failed");
    triggers = (Array.isArray(reply.triggers) ? reply.triggers : []) as TriggerRecord[];
  } else {
    triggers = await loadTriggers(dataDirectory());
  }
  if (has(args, "json")) process.stdout.write(`${JSON.stringify(triggers, null, 2)}\n`);
  else if (!triggers.length) process.stdout.write("No triggers.\n");
  else for (const trigger of triggers) process.stdout.write(`${triggerLine(trigger)}\n`);
  return 0;
}

async function deleteFrom(args: Args, host?: DaemonHost): Promise<number> {
  const id = args.positional[1];
  if (!id) throw new Error("Usage: graft trigger delete <id> (from graft trigger list)");
  let removed: boolean;
  if (host?.hasRemoteTarget()) {
    const reply = await (await host.connect()).triggers({ action: "delete", id });
    if (reply.ok !== true && reply.removed !== false)
      triggerFailure(reply, "trigger delete failed");
    removed = reply.removed === true;
  } else {
    removed = await deleteTrigger(id, dataDirectory());
  }
  process.stdout.write(removed ? `Deleted trigger ${id}.\n` : `No trigger ${id}.\n`);
  return removed ? 0 : 1;
}

async function runTrigger(args: Args, host?: DaemonHost): Promise<number> {
  const action = args.positional[0];
  if (action === "create") return createFrom(args, host);
  if (action === "list") return listFrom(args, host);
  if (action === "delete") return deleteFrom(args, host);
  throw new Error(USAGE);
}

export function triggerCommand(host?: DaemonHost): Command {
  return {
    name: "trigger",
    group: "Graft",
    summary: "instant reflexes on browser events: run JS or POST a webhook when one matches",
    help: `Usage: graft trigger create --on url|dom|ws|download --match <pattern> (--run "<js>" | --webhook <url>)
       graft trigger list [--json]
       graft trigger delete <id>

A trigger fires the moment a matching browser event arrives, on the listeners Graft already
runs (tabs.onUpdated for url, the page observer for dom, Network.webSocketFrameReceived for
ws, downloads.onChanged for download) — no polling, no model turn. --run executes its JS in a
browser cell; --webhook POSTs {id, triggerId, on, match, event, firedAt} (X-Graft-Delivery:
<id>, 5s bound, non-2xx reported). Exactly one of --run / --webhook.

Patterns: re:<regex> is a regular expression; a pattern containing * is an anchored glob
(* matches any run); anything else is a plain substring. Subjects: url = the page URL,
dom = observed text plus added-element selectors (div.hit, #id.cls), ws = socket URL +
payload preview, download = filename (URL when there is none).
Triggers persist in the Graft data directory (triggers.json).`,
    run: (args) => runTrigger(args, host),
  };
}
