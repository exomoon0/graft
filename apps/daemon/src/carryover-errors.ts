// Typed failures for scoped site carryover; messages never carry cookie or storage values.
export type CarryoverErrorCode =
  | "CARRYOVER_APPROVAL_REQUIRED"
  | "CARRYOVER_GRANT_INVALID"
  | "CARRYOVER_GRANT_USED"
  | "CARRYOVER_GRANT_EXPIRED"
  | "CARRYOVER_GRANT_REVOKED"
  | "CARRYOVER_ISOLATION_UNVERIFIED"
  | "CARRYOVER_REQUEST_NOT_WAITING"
  | "CARRYOVER_SCOPE_MISMATCH"
  | "SITE_EXCLUDED"
  | "UNSUPPORTED_CARRYOVER"
  | "CARRYOVER_BOUNDS"
  | "CARRYOVER_DECRYPT_FAILED"
  | "CARRYOVER_INVALID_ENVELOPE"
  | "CARRYOVER_SOURCE_EMPTY"
  | "CARRYOVER_PROFILE_OFFLINE"
  | "CARRYOVER_TAB_NOT_FOUND"
  | "CARRYOVER_SESSION_UNKNOWN"
  | "CARRYOVER_SESSION_EXPIRED"
  | "CARRYOVER_SOURCE_FAILED"
  | "CARRYOVER_IMPORT_FAILED"
  | "CARRYOVER_SOURCE_ACCOUNT_MISMATCH";

export class CarryoverError extends Error {
  readonly code: CarryoverErrorCode;

  constructor(code: CarryoverErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CarryoverError";
    this.code = code;
  }
}

export function carryoverErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
