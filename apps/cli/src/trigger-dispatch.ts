// Firing one trigger (webhook POST or --run cell) lives in @graft/location so the daemon's live
// bridge dispatches with the same bounded, allowlisted delivery. This module stays as the CLI's
// import surface.
export {
  TRIGGER_WEBHOOK_TIMEOUT_MS,
  webhookEvent,
  deliverTriggerWebhook,
  dispatchTrigger,
} from "@graft/location";
export type { DispatchDeps, DispatchOutcome } from "@graft/location";
