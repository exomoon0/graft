import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { TRIGGER_KINDS, isTriggerKind, type TriggerRecord } from "./trigger-match.js";
import { createTrigger, deleteTrigger, loadTriggers } from "./trigger-store.js";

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

async function createFrom(args: Args): Promise<number> {
  const on = flag(args, "on");
  if (!on || !isTriggerKind(on)) throw new Error(USAGE);
  const run = flag(args, "run");
  const webhook = flag(args, "webhook");
  const record = await createTrigger(
    {
      on,
      match: flag(args, "match") ?? "",
      ...(run ? { run } : {}),
      ...(webhook ? { webhook } : {}),
    },
    dataDirectory(),
  );
  process.stdout.write(`${has(args, "json") ? JSON.stringify(record) : triggerLine(record)}\n`);
  return 0;
}

async function listFrom(args: Args): Promise<number> {
  const triggers = await loadTriggers(dataDirectory());
  if (has(args, "json")) process.stdout.write(`${JSON.stringify(triggers, null, 2)}\n`);
  else if (!triggers.length) process.stdout.write("No triggers.\n");
  else for (const trigger of triggers) process.stdout.write(`${triggerLine(trigger)}\n`);
  return 0;
}

async function deleteFrom(args: Args): Promise<number> {
  const id = args.positional[1];
  if (!id) throw new Error("Usage: graft trigger delete <id> (from graft trigger list)");
  const removed = await deleteTrigger(id, dataDirectory());
  process.stdout.write(removed ? `Deleted trigger ${id}.\n` : `No trigger ${id}.\n`);
  return removed ? 0 : 1;
}

async function runTrigger(args: Args): Promise<number> {
  const action = args.positional[0];
  if (action === "create") return createFrom(args);
  if (action === "list") return listFrom(args);
  if (action === "delete") return deleteFrom(args);
  throw new Error(USAGE);
}

export function triggerCommand(): Command {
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
    run: (args) => runTrigger(args),
  };
}
