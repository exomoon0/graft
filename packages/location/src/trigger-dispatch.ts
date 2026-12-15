import { randomUUID } from "node:crypto";
import { matchesTrigger, type TriggerEvent, type TriggerRecord } from "./trigger-match.js";

// Firing one trigger: a matching browser event either runs its deterministic JS hook in a
// browser cell, or POSTs the event to its webhook. Webhook delivery is bounded (5s, no
// redirects followed by hand — a non-2xx is reported, never thrown) and never carries
// anything beyond the allowlisted event fields below.

export const TRIGGER_WEBHOOK_TIMEOUT_MS = 5000;

export interface DispatchDeps {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
  /** Runs a --run hook (the CLI wires this to a daemon browser cell). */
  runCode?: (code: string) => Promise<unknown>;
}

export interface DispatchOutcome {
  matched: boolean;
  ok: boolean;
  via?: "webhook" | "run";
  status?: number;
  value?: unknown;
  error?: string;
}

/** The event fields a webhook may see: bounded previews, never page content or secrets.
 *  The URL keeps only origin + path — a query can carry a session token. */
export function webhookEvent(event: TriggerEvent): Record<string, unknown> {
  const url = event.url ? (event.url.split("#")[0]?.split("?")[0] ?? "").slice(0, 2048) : "";
  return {
    kind: event.kind,
    ...(url ? { url } : {}),
    ...(event.text ? { text: event.text.slice(0, 500) } : {}),
    ...(event.selector ? { selector: event.selector.slice(0, 500) } : {}),
    ...(event.payload ? { payload: event.payload.slice(0, 500) } : {}),
    ...(event.filename ? { filename: event.filename.slice(0, 500) } : {}),
    ...(event.mimeType ? { mimeType: event.mimeType.slice(0, 200) } : {}),
    ...(typeof event.tabId === "number" ? { tabId: event.tabId } : {}),
  };
}

function failure(message: string): string {
  return message.slice(0, 500);
}

/** One webhook POST: bounded wait, reported outcome, never a throw. */
export async function deliverTriggerWebhook(
  trigger: Pick<TriggerRecord, "id" | "on" | "match" | "webhook">,
  event: TriggerEvent,
  deps: DispatchDeps = {},
): Promise<DispatchOutcome> {
  if (!trigger.webhook) return { matched: true, ok: false, error: "trigger has no webhook" };
  const id = randomUUID();
  const body = JSON.stringify({
    id,
    triggerId: trigger.id,
    on: trigger.on,
    match: trigger.match,
    event: webhookEvent(event),
    firedAt: (deps.now ?? (() => new Date()))().toISOString(),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? TRIGGER_WEBHOOK_TIMEOUT_MS);
  try {
    const reply = await (deps.fetchFn ?? fetch)(trigger.webhook, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Graft-Delivery": id,
        "X-Graft-Trigger": trigger.id,
      },
      body,
      signal: controller.signal,
      redirect: "manual",
    });
    if (reply.status >= 200 && reply.status < 300)
      return { matched: true, ok: true, via: "webhook", status: reply.status };
    return {
      matched: true,
      ok: false,
      via: "webhook",
      status: reply.status,
      error: `HTTP ${reply.status}`,
    };
  } catch (error) {
    return {
      matched: true,
      ok: false,
      via: "webhook",
      error: failure(error instanceof Error ? error.message : "webhook delivery failed"),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Fire a trigger for one event when it matches; a non-match costs nothing. */
export async function dispatchTrigger(
  trigger: TriggerRecord,
  event: TriggerEvent,
  deps: DispatchDeps = {},
): Promise<DispatchOutcome> {
  if (!matchesTrigger(trigger, event)) return { matched: false, ok: false };
  if (trigger.webhook) return deliverTriggerWebhook(trigger, event, deps);
  if (!deps.runCode)
    return { matched: true, ok: false, via: "run", error: "no code runner configured" };
  try {
    const value = await deps.runCode(trigger.run ?? "");
    return { matched: true, ok: true, via: "run", value };
  } catch (error) {
    return {
      matched: true,
      ok: false,
      via: "run",
      error: failure(error instanceof Error ? error.message : "the trigger code failed"),
    };
  }
}
