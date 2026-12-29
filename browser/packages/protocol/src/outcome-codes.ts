// Unified closed refusal and replay outcome taxonomy shared by @browserkit/engine,
// @browserkit/site-mapper, and the CLI/MCP bridge, plus the persisted Door credential-TTL gate
// that prevents redundant browser relaunches while a clearance cookie is still live.

export const OUTCOME_CODES = [
  "session_required",
  "auth_expired",
  "drifted",
  "request_signed",
  "address_refused",
  "outcome_unknown",
  "write_applied",
  "door",
  "origin_outside_scope",
  "tab_read_only",
  "permission_read_only",
  "consent_required",
  "binding_stale",
  "background_unavailable",
  "blocked",
  "interactive_challenge",
] as const;

export type OutcomeCode = (typeof OUTCOME_CODES)[number];

const OUTCOME_CODE_SET: ReadonlySet<string> = new Set(OUTCOME_CODES);

export function isOutcomeCode(value: unknown): value is OutcomeCode {
  return typeof value === "string" && OUTCOME_CODE_SET.has(value);
}

/** Clearance descriptor for a bot/interstitial door whose credential cookie avoids relaunches. */
export interface Door {
  /** Challenge/door vendor or kind (e.g. "cloudflare", "datadome", "akamai", "perimeterx", "generic"). */
  kind: string;
  /** Cookie or credential name holding the live clearance (e.g. "cf_clearance"). */
  credential: string;
  /** Maximum lifetime in seconds that this clearance is trusted before re-checking. */
  maxAge: number;
}

export interface DoorClearance extends Door {
  origin: string;
  /** Epoch ms when the clearance was observed/recorded. */
  grantedAt: number;
  /** Epoch ms when the clearance expires (`grantedAt + maxAge * 1000`). */
  expiresAt: number;
}

export interface RefusalDetail {
  /** Human-readable short reason for the refusal or outcome. */
  reason?: string | undefined;
  /** Suggested next tool or call to recover deterministically. */
  next_call?: string | undefined;
  /** Door descriptor when `code === "door"` or `"interactive_challenge"`. */
  door?: Door | undefined;
}

export interface RefusalOutcome {
  code: OutcomeCode;
  message: string;
  detail?: RefusalDetail | undefined;
}

/** Classify common refusal/error messages across engine and site-mapper into the closed enum. */
export function classifyRefusalMessage(message: string): OutcomeCode | undefined {
  if (/PRIVATE_NETWORK:|address_refused|pinned address|loopback|169\.254\.169\.254/i.test(message))
    return "address_refused";
  if (/TAB_READ_ONLY|tab_read_only/i.test(message)) return "tab_read_only";
  if (/PERMISSION_READ_ONLY|permission_read_only/i.test(message)) return "permission_read_only";
  if (/TAB_ORIGIN_BLOCKED|origin_outside_scope/i.test(message)) return "origin_outside_scope";
  if (/consent_required|cookie notice only offers to accept/i.test(message))
    return "consent_required";
  if (/binding_stale|TARGET_LOST|STALE_REF/i.test(message)) return "binding_stale";
  if (/background_unavailable/i.test(message)) return "background_unavailable";
  if (/interactive_challenge|verify you are human|visible captcha/i.test(message))
    return "interactive_challenge";
  if (/request_signed/i.test(message)) return "request_signed";
  if (/outcome_unknown/i.test(message)) return "outcome_unknown";
  if (/write_applied/i.test(message)) return "write_applied";
  if (/session_required/i.test(message)) return "session_required";
  if (/auth_expired/i.test(message)) return "auth_expired";
  if (/\bdoor\b|cf_clearance|just a moment|checking your browser/i.test(message)) return "door";
  return undefined;
}

/** Attach canonical `code` and optional `detail` to an error without replacing its class/message. */
export function attachOutcomeCode<T>(
  error: T,
  code: OutcomeCode | undefined,
  detail?: RefusalDetail,
): T {
  if (!code || !error || typeof error !== "object") return error;
  Object.defineProperty(error, "code", {
    value: code,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(error, "replayCode", {
    value: code,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  if (detail) {
    Object.defineProperty(error, "detail", {
      value: detail,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return error;
}

/** Minimal async key/value persistence interface for DoorGate (e.g. chrome.storage.session/local). */
export interface DoorStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

const DEFAULT_DOOR_STORAGE_KEY = "graft-door-clearances";

function normalizeOriginKey(originOrUrl: string): string {
  try {
    return new URL(originOrUrl).origin;
  } catch {
    return originOrUrl.trim().toLowerCase();
  }
}

/**
 * Persisted Door credential-TTL gate. Records clearance cookies with their `maxAge` (seconds)
 * per origin and answers `isClearanceLive` / `shouldRelaunchBrowser` so callers avoid redundant
 * browser relaunches while a clearance cookie is still valid.
 */
export class DoorGate {
  private readonly entries = new Map<string, DoorClearance>();
  private hydrated = false;
  private hydratePromise: Promise<void> | undefined;

  constructor(
    private readonly storage?: DoorStorage,
    private readonly storageKey = DEFAULT_DOOR_STORAGE_KEY,
    private readonly now: () => number = Date.now,
  ) {}

  async hydrate(): Promise<void> {
    if (this.hydrated || !this.storage) {
      this.hydrated = true;
      return;
    }
    this.hydratePromise ??= (async () => {
      try {
        const raw = await this.storage!.get(this.storageKey);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Partial<DoorClearance>;
            if (
              typeof rec.origin === "string" &&
              typeof rec.kind === "string" &&
              typeof rec.credential === "string" &&
              typeof rec.maxAge === "number" &&
              typeof rec.grantedAt === "number" &&
              typeof rec.expiresAt === "number"
            ) {
              if (!this.entries.has(rec.origin)) this.entries.set(rec.origin, rec as DoorClearance);
            }
          }
        }
      } catch {
        // Storage failures degrade cleanly to in-memory gating.
      } finally {
        this.hydrated = true;
      }
    })();
    return this.hydratePromise;
  }

  private async persist(): Promise<void> {
    if (!this.storage) return;
    try {
      await this.storage.set(this.storageKey, [...this.entries.values()]);
    } catch {
      // Best-effort persistence.
    }
  }

  /** Record a live clearance for `originOrUrl`. Returns the persisted record, or undefined if maxAge <= 0. */
  async recordClearance(
    originOrUrl: string,
    door: Door,
    grantedAt = this.now(),
  ): Promise<DoorClearance | undefined> {
    await this.hydrate();
    const origin = normalizeOriginKey(originOrUrl);
    if (!origin || !door.kind || !door.credential || !(door.maxAge > 0)) {
      this.entries.delete(origin);
      await this.persist();
      return undefined;
    }
    const record: DoorClearance = {
      origin,
      kind: door.kind,
      credential: door.credential,
      maxAge: door.maxAge,
      grantedAt,
      expiresAt: grantedAt + Math.floor(door.maxAge * 1000),
    };
    this.entries.set(origin, record);
    await this.persist();
    return record;
  }

  /** Returns the live clearance record for `originOrUrl`, pruning it if expired. */
  async getClearance(originOrUrl: string, at = this.now()): Promise<DoorClearance | undefined> {
    await this.hydrate();
    const origin = normalizeOriginKey(originOrUrl);
    const record = this.entries.get(origin);
    if (!record) return undefined;
    if (record.expiresAt <= at) {
      this.entries.delete(origin);
      await this.persist();
      return undefined;
    }
    return record;
  }

  /** True while a persisted clearance credential for `originOrUrl` has not expired. */
  async isClearanceLive(originOrUrl: string, at = this.now()): Promise<boolean> {
    return (await this.getClearance(originOrUrl, at)) !== undefined;
  }

  /**
   * Returns false when a live clearance credential already covers `originOrUrl` (avoiding a
   * redundant browser relaunch). Returns true when no live clearance exists or it has expired.
   */
  async shouldRelaunchBrowser(originOrUrl: string, at = this.now()): Promise<boolean> {
    return !(await this.isClearanceLive(originOrUrl, at));
  }

  async clear(originOrUrl?: string): Promise<void> {
    await this.hydrate();
    if (originOrUrl === undefined) this.entries.clear();
    else this.entries.delete(normalizeOriginKey(originOrUrl));
    await this.persist();
  }
}
