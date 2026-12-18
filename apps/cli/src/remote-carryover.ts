// CLI/MCP orchestration for scoped on-demand per-site session carryover. The local daemon
// exports only the approved site's cookies/storage into an encrypted ephemeral envelope; the
// remote daemon imports, reloads and observes truthfully, or falls back to a live hand-off.
// Plaintext never crosses this process: only ciphertext and redacted receipts are handled.
import {
  CarryoverExportResultSchema,
  CarryoverPrepareResultSchema,
  CarryoverReceiptSchema,
  isCarryoverProtectedHost,
  scrubSecretText,
  type CarryoverReceipt,
} from "@graft/protocol";
import { dataDirectory } from "./client.js";
import {
  normalizeCarryoverExclusionSite,
  readCarryoverPolicyDocument,
} from "./remote-carryover-policy.js";

type Json = Record<string, unknown>;

export interface CarryoverCoreClient {
  carryover(body: Json, timeoutMs?: number): Promise<Json>;
}

export interface RemoteCarryoverInput {
  local: CarryoverCoreClient;
  remote: CarryoverCoreClient;
  remoteName: string;
  requestId: string;
  site: string;
  account: string;
  /** Local Chrome profile where the approved site is signed in. */
  profile: string;
  /** Remote Chrome profile (defaults to the waiting request's profile). */
  targetProfile?: string;
  /** Explicit owner approval; required every time. */
  approve: boolean;
  tabId?: number;
  dataDir?: string;
  timeoutMs?: number;
}

function requireText(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`CARRYOVER_INPUT: ${label} is required.`);
  return text;
}

function siteExcluded(site: string, excludedSites: readonly string[]): boolean {
  let host: string;
  try {
    host = normalizeCarryoverExclusionSite(site);
  } catch {
    host = site.trim().toLowerCase().replace(/:\d+$/, "");
  }
  if (isCarryoverProtectedHost(host)) return true;
  return excludedSites.some((raw) => {
    const excluded = normalizeCarryoverExclusionSite(raw);
    return host === excluded || host.endsWith(`.${excluded}`);
  });
}

async function step(
  client: CarryoverCoreClient,
  action: "prepare" | "export" | "import",
  body: Json,
  timeoutMs: number,
): Promise<unknown> {
  const reply = await client.carryover({ ...body, action }, timeoutMs);
  if (reply.ok !== true) {
    const message = scrubSecretText(String(reply.error ?? `${action} failed`)).slice(0, 2000);
    throw new Error(message);
  }
  if (reply.result === undefined)
    throw new Error(`CARRYOVER_PROTOCOL: ${action} returned no result.`);
  return reply.result;
}

function sameBinding(left: { [key: string]: unknown }, right: { [key: string]: unknown }): boolean {
  return (
    left.host === right.host &&
    left.profile === right.profile &&
    left.site === right.site &&
    left.account === right.account &&
    left.requestId === right.requestId &&
    left.operation === right.operation
  );
}

async function assertCarryoverAllowed(input: RemoteCarryoverInput, site: string): Promise<void> {
  const dataDir = input.dataDir ?? dataDirectory();
  let policy;
  try {
    policy = await readCarryoverPolicyDocument(dataDir);
  } catch (error) {
    throw new Error(
      `CARRYOVER_POLICY_INVALID: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (policy.policy === "off")
    throw new Error("UNSUPPORTED_CARRYOVER: carryover is turned off in settings.");
  if (siteExcluded(site, policy.excludedSites))
    throw new Error(`SITE_EXCLUDED: ${site} is on the carryover exclusion list or protected.`);
  if (input.approve !== true && policy.policy !== "allow")
    throw new Error(
      "CARRYOVER_APPROVAL_REQUIRED: explicit approval (--approve) is required for scoped carryover.",
    );
}

/**
 * Runs the three authenticated daemon steps and returns a redacted structured receipt.
 * Requires explicit `approve: true` unless carryoverPolicy=allow; never returns the envelope or
 * any plaintext value.
 */
export async function runRemoteCarryover(input: RemoteCarryoverInput): Promise<CarryoverReceipt> {
  const requestId = requireText(input.requestId, "requestId");
  const site = requireText(input.site, "site");
  const account = requireText(input.account, "account");
  const profile = requireText(input.profile, "profile");
  await assertCarryoverAllowed(input, site);
  const timeoutMs = input.timeoutMs ?? 120_000;
  const targetProfile = input.targetProfile?.trim() || undefined;
  const prepared = CarryoverPrepareResultSchema.parse(
    await step(
      input.remote,
      "prepare",
      {
        approve: true,
        approvalId: requestId,
        host: input.remoteName,
        site,
        account,
        ...(targetProfile ? { targetProfile } : {}),
      },
      timeoutMs,
    ),
  );
  const exported = CarryoverExportResultSchema.parse(
    await step(
      input.local,
      "export",
      {
        approve: true,
        approvalId: requestId,
        host: input.remoteName,
        site,
        account,
        sourceProfile: profile,
        publicKey: prepared.publicKey,
        binding: prepared.binding,
        ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      },
      timeoutMs,
    ),
  );
  if (!sameBinding(prepared.binding, exported.binding))
    throw new Error("CARRYOVER_SCOPE_MISMATCH: local export binding does not match prepare.");
  const receipt = CarryoverReceiptSchema.parse(
    await step(
      input.remote,
      "import",
      {
        approve: true,
        approvalId: requestId,
        host: input.remoteName,
        sessionId: prepared.sessionId,
        envelope: exported.envelope,
        publicKey: exported.publicKey,
        binding: prepared.binding,
        ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      },
      timeoutMs,
    ),
  );
  if (!sameBinding(prepared.binding, receipt.binding))
    throw new Error("CARRYOVER_SCOPE_MISMATCH: remote receipt binding does not match prepare.");
  return redactCarryoverReceipt(receipt);
}

function redactObserved(observed: CarryoverReceipt["observed"]): CarryoverReceipt["observed"] {
  if (!observed) return undefined;
  return {
    signedIn: observed.signedIn,
    ...(observed.account ? { account: scrubSecretText(observed.account).slice(0, 200) } : {}),
    ...(observed.accounts
      ? { accounts: observed.accounts.map((item) => scrubSecretText(item).slice(0, 200)) }
      : {}),
    ...(observed.evidence
      ? { evidence: observed.evidence.map((item) => scrubSecretText(item).slice(0, 200)) }
      : {}),
    ...(observed.observedAt ? { observedAt: observed.observedAt.slice(0, 60) } : {}),
    ...(observed.challenge ? { challenge: scrubSecretText(observed.challenge).slice(0, 40) } : {}),
  };
}

/** Redacts only text fields; count fields stay numbers (never scrubbed as secret keys). */
export function redactCarryoverReceipt(receipt: CarryoverReceipt): CarryoverReceipt {
  const observed = redactObserved(receipt.observed);
  return CarryoverReceiptSchema.parse({
    ...receipt,
    ...(observed ? { observed } : {}),
    ...(receipt.verifiedAccount
      ? { verifiedAccount: scrubSecretText(receipt.verifiedAccount).slice(0, 200) }
      : {}),
    ...(receipt.fallback
      ? {
          fallback: {
            ...receipt.fallback,
            ...(receipt.fallback.detail
              ? { detail: scrubSecretText(receipt.fallback.detail).slice(0, 500) }
              : {}),
          },
        }
      : {}),
    ...(receipt.detail ? { detail: scrubSecretText(receipt.detail).slice(0, 1000) } : {}),
  });
}

/** Human-readable receipt line; never includes cookie/storage values or tokens. */
export function formatRemoteCarryover(receipt: CarryoverReceipt): string {
  const binding = receipt.binding;
  const scope = `${binding.site} (${binding.account}) on ${binding.host} profile ${binding.profile}`;
  const summary = `${receipt.summary.cookies} cookies, ${receipt.summary.localStorageEntries} localStorage, ${receipt.summary.sessionStorageEntries} sessionStorage`;
  if (receipt.outcome === "verified-signed-in") {
    return (
      `verified signed-in ${scope} as ${receipt.verifiedAccount ?? binding.account} (${summary}); ` +
      `${receipt.requestResolved ? "request resumed" : "request still waiting"}\n`
    );
  }
  const fallback = receipt.fallback;
  const where = fallback?.url
    ? `live hand-off: ${fallback.url}`
    : fallback?.requestPath
      ? `live hand-off: ${fallback.requestPath}`
      : "live hand-off requested";
  return (
    `fallback (${fallback?.reason ?? "unverified"}) ${scope}: carried session was not verified ` +
    `(${summary}); ${where}${fallback?.detail ? ` — ${fallback.detail}` : ""}\n`
  );
}
