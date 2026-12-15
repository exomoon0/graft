// Persisting triggers (<data dir>/triggers.json) lives in @graft/location: the CLI writes the
// file, the daemon's bridge reads and watches the same file. This module stays as the CLI's
// import surface.
export {
  triggersPath,
  parseTriggerRecord,
  loadTriggers,
  saveTriggers,
  createTrigger,
  deleteTrigger,
} from "@graft/location";
export type { TriggerInput } from "@graft/location";
