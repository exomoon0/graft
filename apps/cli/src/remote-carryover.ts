// CLI/MCP orchestration for scoped on-demand per-site session carryover. The local daemon
// exports only the approved site's cookies/storage into an encrypted ephemeral envelope; the
// remote daemon imports, reloads and observes truthfully, or falls back to a live hand-off.
// Plaintext never crosses this process: only ciphertext and redacted receipts are handled.
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CarryoverExportResultSchema,
  CarryoverInfoResultSchema,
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
  /** Exact source tab id; omitted resolves an open tab for the site on the source profile. */
  sourceTabId?: number;
  /** Exact destination tab id (the approved waiting request's tab). */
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
  action: "info" | "prepare" | "export" | "import",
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
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readTrustFileText(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error(`Refusing ${path}: it must be a regular file.`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      throw new Error(`Refusing ${path}: it must be mode 600.`);
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseTrustIssuers(text: string | undefined): Map<string, string> {
  const existing = new Map<string, string>();
  if (!text) return existing;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("CARRYOVER_GRANT_INVALID: carryover grant trust file is not valid JSON.");
  }
  const rows = (parsed as { issuers?: unknown })?.issuers;
  if (!Array.isArray(rows)) return existing;
  for (const row of rows) {
    const rowHost = (row as { host?: unknown })?.host;
    const rowKey = (row as { publicKey?: unknown })?.publicKey;
    if (typeof rowHost === "string" && typeof rowKey === "string")
      existing.set(rowHost.trim(), rowKey.trim());
  }
  return existing;
}

async function pinCarryoverIssuer(dataDir: string, host: string, publicKey: string): Promise<void> {
  if (!(await isExistingDirectory(dataDir))) return;
  const path = join(dataDir, "carryover-grant-trust.json");
  const existing = parseTrustIssuers(await readTrustFileText(path));
  existing.set(host.trim(), publicKey.trim());
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = {
    version: 1,
    issuers: [...existing.entries()].map(([issuerHost, issuerPublicKey]) => ({
      host: issuerHost,
      publicKey: issuerPublicKey,
    })),
  };
  await writeFile(temporary, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temporary, 0o600);
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

/**
 * Runs the authenticated daemon steps and returns a redacted structured receipt. Under
 * carryoverPolicy=ask the first prepare registers a proposal in the destination /approvals page
 * and fails closed until the human approves it; retrying the same command then claims the
 * single-use server-minted grant. Never returns the envelope or any plaintext value.
 */
interface PreparedCarryover {
  prepared: ReturnType<typeof CarryoverPrepareResultSchema.parse>;
  localInfo: ReturnType<typeof CarryoverInfoResultSchema.parse>;
}

async function prepareRemoteCarryover(input: {
  local: CarryoverCoreClient;
  remote: CarryoverCoreClient;
  remoteName: string;
  requestId: string;
  site: string;
  account: string;
  profile: string;
  targetProfile?: string | undefined;
  dataDir: string;
  timeoutMs: number;
}): Promise<PreparedCarryover> {
  const localInfo = CarryoverInfoResultSchema.parse(
    await step(input.local, "info", {}, input.timeoutMs),
  );
  const remoteInfo = CarryoverInfoResultSchema.parse(
    await step(input.remote, "info", {}, input.timeoutMs),
  );
  const prepared = CarryoverPrepareResultSchema.parse(
    await step(
      input.remote,
      "prepare",
      {
        approvalId: input.requestId,
        sourceHost: localInfo.hostName,
        sourceProfile: input.profile,
        host: input.remoteName,
        site: input.site,
        account: input.account,
        ...(input.targetProfile ? { targetProfile: input.targetProfile } : {}),
      },
      input.timeoutMs,
    ),
  );
  if (
    prepared.targetHost !== remoteInfo.hostName ||
    prepared.binding.host !== remoteInfo.hostName ||
    prepared.grantIssuer !== remoteInfo.hostName ||
    prepared.grantIssuerPublicKey !== remoteInfo.grantPublicKey
  )
    throw new Error(
      "CARRYOVER_GRANT_INVALID: destination daemon identity changed between info and prepare.",
    );
  if (!prepared.grant)
    throw new Error(
      "CARRYOVER_APPROVAL_REQUIRED: human approval in /approvals is required for scoped carryover.",
    );
  await pinCarryoverIssuer(input.dataDir, prepared.grantIssuer, prepared.grantIssuerPublicKey);
  return { prepared, localInfo };
}

export async function runRemoteCarryover(input: RemoteCarryoverInput): Promise<CarryoverReceipt> {
  const requestId = requireText(input.requestId, "requestId");
  const site = requireText(input.site, "site");
  const account = requireText(input.account, "account");
  const profile = requireText(input.profile, "profile");
  await assertCarryoverAllowed(input, site);
  const timeoutMs = input.timeoutMs ?? 120_000;
  const dataDir = input.dataDir ?? dataDirectory();
  const { prepared, localInfo } = await prepareRemoteCarryover({
    local: input.local,
    remote: input.remote,
    remoteName: input.remoteName,
    requestId,
    site,
    account,
    profile,
    targetProfile: input.targetProfile?.trim() || undefined,
    dataDir,
    timeoutMs,
  });
  const grant = prepared.grant;
  if (!grant) throw new Error("CARRYOVER_APPROVAL_REQUIRED: carryover grant missing.");
  const sourceTab = input.sourceTabId !== undefined ? { tabId: input.sourceTabId } : {};
  const destTab = input.tabId !== undefined ? { tabId: input.tabId } : {};
  const exported = CarryoverExportResultSchema.parse(
    await step(
      input.local,
      "export",
      {
        approvalId: requestId,
        sourceHost: localInfo.hostName,
        sourceProfile: profile,
        host: input.remoteName,
        site,
        account,
        publicKey: prepared.publicKey,
        binding: prepared.binding,
        grant,
        ...sourceTab,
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
        approvalId: requestId,
        sourceHost: localInfo.hostName,
        host: input.remoteName,
        sessionId: prepared.sessionId,
        envelope: exported.envelope,
        publicKey: exported.publicKey,
        binding: prepared.binding,
        grant,
        ...destTab,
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
