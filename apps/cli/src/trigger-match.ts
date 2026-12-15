// The pattern engine lives in @graft/location so the daemon's live trigger bridge matches with
// exactly the rules `graft trigger` stores by. This module stays as the CLI's import surface.
export {
  TRIGGER_KINDS,
  escapeRegExp,
  validateTriggerPattern,
  patternMatches,
  eventSubject,
  matchesTrigger,
  isTriggerKind,
} from "@graft/location";
export type { TriggerKind, TriggerRecord, TriggerEvent } from "@graft/location";
