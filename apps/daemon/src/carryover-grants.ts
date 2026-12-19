// Server-verifiable single-use human approval grants for scoped site carryover.
//
// A grant is minted only by the approvals flow (`approve-carryover` on a waiting HumanRequest
// with a pending carryover proposal). It is an Ed25519-signed statement bound to the exact
// source/destination hosts and profiles, exact origins, expected account, HumanRequest id and
// expiry. Every operation consumes its own single-use slot; changing any bound field, replaying
// a step, expiring the grant, revoking the request or switching policy off all fail closed.
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CarryoverError } from "./carryover-errors.js";

export const CARRYOVER_GRANT_PREFIX = "graft-carryover-grant.v1";
export const CARRYOVER_GRANT_TTL_MS = 120_000;
export const CARRYOVER_PROPOSAL_TTL_MS = 300_000;
export const CARRYOVER_GRANT_TRUST_FILE = "carryover-grant-trust.json";

export interface CarryoverGrantBinding {
  sourceHost: string;
  sourceProfile: string;
  destHost: string;
  destProfile: string;
  origins: string[];
  site: string;
  account: string;
  requestId: string;
}

export type CarryoverApprovalBasis = "human" | "policy-allow";

export interface CarryoverGrantPayload extends CarryoverGrantBinding {
  version: 1;
  grantId: string;
  issuer: string;
  issuerPublicKey: string;
  /** Only a human /approvals decision mints `human`; policy=allow may mint its own. */
  approvedBy: CarryoverApprovalBasis;
  issuedAt: number;
  expiresAt: number;
}

export interface PendingCarryoverProposal extends CarryoverGrantBinding {
  proposalId: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovedCarryoverGrant {
  grantId: string;
  token: string;
  payload: CarryoverGrantPayload;
}

interface GrantRecord {
  payload: CarryoverGrantPayload;
  token: string;
  usedOps: Set<string>;
  revoked: boolean;
}

interface DirectoryGrantState {
  privateKey: KeyObject;
  publicKey: string;
  proposals: Map<string, PendingCarryoverProposal>;
  grants: Map<string, GrantRecord>;
  usedRemoteOps: Set<string>;
  revokedRequests: Set<string>;
}

const states = new Map<string, DirectoryGrantState>();

function canonicalOrigins(origins: readonly string[]): string[] {
  return [...new Set(origins.map((origin) => origin.trim().toLowerCase()))].sort();
}

function bindingOf(input: CarryoverGrantBinding): CarryoverGrantBinding {
  return {
    sourceHost: input.sourceHost.trim(),
    sourceProfile: input.sourceProfile.trim(),
    destHost: input.destHost.trim(),
    destProfile: input.destProfile.trim(),
    origins: canonicalOrigins(input.origins),
    site: input.site.trim().toLowerCase(),
    account: input.account.trim(),
    requestId: input.requestId.trim(),
  };
}

function sameOrigins(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export function sameGrantBinding(
  left: CarryoverGrantBinding,
  right: CarryoverGrantBinding,
): boolean {
  return (
    left.sourceHost === right.sourceHost &&
    left.sourceProfile === right.sourceProfile &&
    left.destHost === right.destHost &&
    left.destProfile === right.destProfile &&
    left.site === right.site &&
    left.account === right.account &&
    left.requestId === right.requestId &&
    sameOrigins(canonicalOrigins(left.origins), canonicalOrigins(right.origins))
  );
}

function stateFor(directory: string): DirectoryGrantState {
  let state = states.get(directory);
  if (!state) {
    const pair = generateKeyPairSync("ed25519");
    const publicKey = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    state = {
      privateKey: pair.privateKey,
      publicKey,
      proposals: new Map(),
      grants: new Map(),
      usedRemoteOps: new Set(),
      revokedRequests: new Set(),
    };
    states.set(directory, state);
  }
  return state;
}

export function localGrantPublicKey(directory: string): string {
  return stateFor(directory).publicKey;
}

function signPayload(payload: CarryoverGrantPayload, privateKey: KeyObject): string {
  const payloadPart = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(payloadPart, "utf8"), privateKey).toString("base64url");
  return `${CARRYOVER_GRANT_PREFIX}.${payloadPart}.${signature}`;
}

interface ParsedGrant {
  payload: CarryoverGrantPayload;
  payloadPart: string;
  signaturePart: string;
}

function malformedGrant(): never {
  throw new CarryoverError("CARRYOVER_GRANT_INVALID", "the carryover approval grant is malformed");
}

function decodeGrantPayload(payloadPart: string): unknown {
  try {
    return JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as unknown;
  } catch {
    return malformedGrant();
  }
}

const GRANT_STRING_FIELDS = [
  "grantId",
  "issuer",
  "issuerPublicKey",
  "sourceHost",
  "sourceProfile",
  "destHost",
  "destProfile",
  "site",
  "account",
  "requestId",
] as const;

function assertGrantPayload(payload: unknown): asserts payload is CarryoverGrantPayload {
  if (!payload || typeof payload !== "object") malformedGrant();
  const record = payload as Record<string, unknown>;
  if (record.version !== 1) malformedGrant();
  if (!GRANT_STRING_FIELDS.every((field) => typeof record[field] === "string")) malformedGrant();
  if (record.approvedBy !== "human" && record.approvedBy !== "policy-allow") malformedGrant();
  if (record.issuer !== record.destHost) malformedGrant();
  const origins = record.origins;
  if (!Array.isArray(origins) || !origins.every((item) => typeof item === "string"))
    malformedGrant();
  if (!Number.isFinite(record.issuedAt) || !Number.isFinite(record.expiresAt)) malformedGrant();
}

function parseGrantToken(token: string): ParsedGrant {
  const raw = String(token ?? "");
  const head = `${CARRYOVER_GRANT_PREFIX}.`;
  if (!raw.startsWith(head)) malformedGrant();
  const parts = raw.slice(head.length).split(".");
  if (parts.length !== 2) malformedGrant();
  const payloadPart = parts[0] ?? "";
  const signaturePart = parts[1] ?? "";
  if (!/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(signaturePart))
    malformedGrant();
  const payload = decodeGrantPayload(payloadPart);
  assertGrantPayload(payload);
  return { payload, payloadPart, signaturePart };
}

function verifyGrantSignature(parsed: ParsedGrant): void {
  try {
    const key = createPublicKey({
      key: Buffer.from(parsed.payload.issuerPublicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    const ok = verify(
      null,
      Buffer.from(parsed.payloadPart, "utf8"),
      key,
      Buffer.from(parsed.signaturePart, "base64url"),
    );
    if (!ok)
      throw new CarryoverError(
        "CARRYOVER_GRANT_INVALID",
        "the carryover approval grant signature is invalid",
      );
  } catch (error) {
    if (error instanceof CarryoverError) throw error;
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      "the carryover approval grant signature is invalid",
    );
  }
}

function assertTrustFileMode(info: {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  mode: number;
}): void {
  if (info.isSymbolicLink() || !info.isFile())
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      `refusing ${CARRYOVER_GRANT_TRUST_FILE}: it must be a regular file`,
    );
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      `refusing ${CARRYOVER_GRANT_TRUST_FILE}: it must be mode 600`,
    );
}

async function readTrustFileText(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    assertTrustFileMode(info);
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseTrustFileRows(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      "carryover grant trust file is not valid JSON",
    );
  }
  const rows = (parsed as { issuers?: unknown })?.issuers;
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    const host = (row as { host?: unknown })?.host;
    const publicKey = (row as { publicKey?: unknown })?.publicKey;
    if (typeof host === "string" && typeof publicKey === "string")
      out.set(host.trim(), publicKey.trim());
  }
  return out;
}

async function trustedIssuerKeys(directory: string): Promise<Map<string, string>> {
  const path = join(directory, CARRYOVER_GRANT_TRUST_FILE);
  return parseTrustFileRows(await readTrustFileText(path));
}

async function assertTrustedIssuer(
  directory: string,
  payload: CarryoverGrantPayload,
): Promise<void> {
  const state = stateFor(directory);
  if (payload.issuerPublicKey === state.publicKey) return;
  const trusted = await trustedIssuerKeys(directory);
  const pinned = trusted.get(payload.destHost);
  if (pinned && pinned === payload.issuerPublicKey) return;
  throw new CarryoverError(
    "CARRYOVER_GRANT_INVALID",
    "the carryover approval grant was not issued by a trusted daemon",
  );
}

function pruneExpired(directory: string, now: number): void {
  const state = states.get(directory);
  if (!state) return;
  for (const [id, proposal] of state.proposals)
    if (proposal.expiresAt <= now) state.proposals.delete(id);
  for (const [id, grant] of state.grants)
    if (grant.payload.expiresAt <= now) state.grants.delete(id);
}

/** Records (or refreshes) the pending human approval proposal for one waiting request. */
export function registerCarryoverProposal(
  directory: string,
  input: CarryoverGrantBinding,
  now: number,
): PendingCarryoverProposal {
  const state = stateFor(directory);
  pruneExpired(directory, now);
  const binding = bindingOf(input);
  if (state.revokedRequests.has(binding.requestId))
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the waiting request was cancelled or denied; no carryover approval can be granted",
    );
  const existing = state.proposals.get(binding.requestId);
  if (existing && sameGrantBinding(existing, binding)) return existing;
  const proposal: PendingCarryoverProposal = {
    ...binding,
    proposalId: randomBytes(12).toString("base64url"),
    createdAt: now,
    expiresAt: now + CARRYOVER_PROPOSAL_TTL_MS,
  };
  state.proposals.set(binding.requestId, proposal);
  return proposal;
}

export function pendingCarryoverProposal(
  directory: string,
  requestId: string,
  now: number,
): PendingCarryoverProposal | undefined {
  const state = states.get(directory);
  if (!state) return undefined;
  pruneExpired(directory, now);
  return state.proposals.get(requestId);
}

/** Mints a single-use signed grant only from a pending human approval proposal. */
export function approveCarryoverProposal(
  directory: string,
  requestId: string,
  now: number,
): ApprovedCarryoverGrant {
  const state = stateFor(directory);
  pruneExpired(directory, now);
  if (state.revokedRequests.has(requestId))
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the waiting request was cancelled or denied; no carryover approval can be granted",
    );
  const proposal = state.proposals.get(requestId);
  if (!proposal)
    throw new CarryoverError(
      "CARRYOVER_APPROVAL_REQUIRED",
      "no pending carryover proposal matches this waiting request",
    );
  state.proposals.delete(requestId);
  const payload: CarryoverGrantPayload = {
    version: 1,
    grantId: randomBytes(18).toString("base64url"),
    issuer: proposal.destHost,
    issuerPublicKey: state.publicKey,
    approvedBy: "human",
    sourceHost: proposal.sourceHost,
    sourceProfile: proposal.sourceProfile,
    destHost: proposal.destHost,
    destProfile: proposal.destProfile,
    origins: proposal.origins,
    site: proposal.site,
    account: proposal.account,
    requestId: proposal.requestId,
    issuedAt: now,
    expiresAt: now + CARRYOVER_GRANT_TTL_MS,
  };
  const token = signPayload(payload, state.privateKey);
  state.grants.set(payload.grantId, { payload, token, usedOps: new Set(), revoked: false });
  return { grantId: payload.grantId, token, payload };
}

/** Mints a server-signed grant for policy=allow without any human approval decision. */
export function mintPolicyAllowGrant(
  directory: string,
  input: CarryoverGrantBinding,
  now: number,
): ApprovedCarryoverGrant {
  const state = stateFor(directory);
  pruneExpired(directory, now);
  const binding = bindingOf(input);
  if (state.revokedRequests.has(binding.requestId))
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the waiting request was cancelled or denied; no carryover approval can be granted",
    );
  const payload: CarryoverGrantPayload = {
    version: 1,
    grantId: randomBytes(18).toString("base64url"),
    issuer: binding.destHost,
    issuerPublicKey: state.publicKey,
    approvedBy: "policy-allow",
    ...binding,
    issuedAt: now,
    expiresAt: now + CARRYOVER_GRANT_TTL_MS,
  };
  const token = signPayload(payload, state.privateKey);
  state.grants.set(payload.grantId, { payload, token, usedOps: new Set(), revoked: false });
  return { grantId: payload.grantId, token, payload };
}

interface PrepareClaimScan {
  grant?: ApprovedCarryoverGrant;
  sawUsed: boolean;
  sawExpired: boolean;
  sawRevoked: boolean;
  sawNonHuman: boolean;
}

function scanPrepareGrants(
  state: DirectoryGrantState,
  binding: CarryoverGrantBinding,
  now: number,
  requireHuman: boolean,
): PrepareClaimScan {
  const scan: PrepareClaimScan = {
    sawUsed: false,
    sawExpired: false,
    sawRevoked: false,
    sawNonHuman: false,
  };
  for (const grant of state.grants.values()) {
    if (!sameGrantBinding(grant.payload, binding)) continue;
    if (grant.revoked) {
      scan.sawRevoked = true;
      continue;
    }
    if (requireHuman && grant.payload.approvedBy !== "human") {
      scan.sawNonHuman = true;
      continue;
    }
    if (grant.payload.expiresAt <= now) {
      state.grants.delete(grant.payload.grantId);
      scan.sawExpired = true;
      continue;
    }
    if (grant.usedOps.has("prepare")) {
      scan.sawUsed = true;
      continue;
    }
    grant.usedOps.add("prepare");
    scan.grant = { grantId: grant.payload.grantId, token: grant.token, payload: grant.payload };
    return scan;
  }
  return scan;
}

function throwPrepareClaimFailure(scan: PrepareClaimScan): never {
  if (scan.sawUsed)
    throw new CarryoverError(
      "CARRYOVER_GRANT_USED",
      "this carryover approval grant was already used to prepare a session",
    );
  if (scan.sawExpired)
    throw new CarryoverError("CARRYOVER_GRANT_EXPIRED", "the carryover approval grant has expired");
  if (scan.sawRevoked)
    throw new CarryoverError("CARRYOVER_GRANT_REVOKED", "the carryover approval grant was revoked");
  throw new CarryoverError(
    "CARRYOVER_APPROVAL_REQUIRED",
    "human approval is required in /approvals for this exact carryover scope",
  );
}

/** Claims the server-side approved grant for `prepare` and consumes that single-use slot. */
export function claimGrantForPrepare(
  directory: string,
  input: CarryoverGrantBinding,
  now: number,
  requireHuman = true,
): ApprovedCarryoverGrant {
  const state = stateFor(directory);
  pruneExpired(directory, now);
  const binding = bindingOf(input);
  if (state.revokedRequests.has(binding.requestId))
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the waiting request was cancelled or denied; no carryover approval can be used",
    );
  const scan = scanPrepareGrants(state, binding, now, requireHuman);
  if (scan.grant) return scan.grant;
  return throwPrepareClaimFailure(scan);
}

export interface ConsumeGrantInput {
  token: string | undefined;
  binding: CarryoverGrantBinding;
  operation: "prepare" | "export" | "import";
  now: number;
  /** When the local policy is ask, only a human /approvals grant may authorize the step. */
  requireHuman?: boolean;
  /** Only the source export may accept a grant minted by another daemon's approvals flow. */
  allowRemoteIssuer?: boolean;
}

function assertGrantMatchesInput(payload: CarryoverGrantPayload, input: ConsumeGrantInput): void {
  const binding = bindingOf(input.binding);
  if (!sameGrantBinding(payload, binding))
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      "the carryover approval grant is bound to a different scope",
    );
  if (payload.expiresAt <= input.now)
    throw new CarryoverError("CARRYOVER_GRANT_EXPIRED", "the carryover approval grant has expired");
  if (input.requireHuman && payload.approvedBy !== "human")
    throw new CarryoverError(
      "CARRYOVER_APPROVAL_REQUIRED",
      "human approval is required in /approvals for this exact carryover scope",
    );
}

function consumeLocalGrant(
  state: DirectoryGrantState,
  payload: CarryoverGrantPayload,
  operation: ConsumeGrantInput["operation"],
): CarryoverGrantPayload {
  const local = state.grants.get(payload.grantId);
  if (!local)
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the carryover approval grant is no longer valid on this daemon",
    );
  if (local.revoked || state.revokedRequests.has(local.payload.requestId))
    throw new CarryoverError("CARRYOVER_GRANT_REVOKED", "the carryover approval grant was revoked");
  if (local.usedOps.has(operation))
    throw new CarryoverError(
      "CARRYOVER_GRANT_USED",
      `this carryover approval grant was already used for ${operation}`,
    );
  local.usedOps.add(operation);
  return local.payload;
}

function consumeRemoteGrant(
  state: DirectoryGrantState,
  payload: CarryoverGrantPayload,
  operation: ConsumeGrantInput["operation"],
): CarryoverGrantPayload {
  const key = `${payload.grantId}:${operation}`;
  if (state.usedRemoteOps.has(key))
    throw new CarryoverError(
      "CARRYOVER_GRANT_USED",
      `this carryover approval grant was already used for ${operation}`,
    );
  state.usedRemoteOps.add(key);
  return payload;
}

/** Verifies signature, trust, exact binding, expiry and single-use slot for one operation. */
export async function consumeCarryoverGrant(
  directory: string,
  input: ConsumeGrantInput,
): Promise<CarryoverGrantPayload> {
  if (!input.token?.trim())
    throw new CarryoverError(
      "CARRYOVER_APPROVAL_REQUIRED",
      "human approval is required in /approvals for this exact carryover scope",
    );
  const parsed = parseGrantToken(input.token);
  verifyGrantSignature(parsed);
  const payload = parsed.payload;
  assertGrantMatchesInput(payload, input);
  await assertTrustedIssuer(directory, payload);
  const state = stateFor(directory);
  const issuedLocally = payload.issuerPublicKey === state.publicKey;
  if (!issuedLocally && input.allowRemoteIssuer !== true)
    throw new CarryoverError(
      "CARRYOVER_GRANT_INVALID",
      "the carryover approval grant must be issued by this daemon",
    );
  if (state.revokedRequests.has(payload.requestId))
    throw new CarryoverError(
      "CARRYOVER_GRANT_REVOKED",
      "the waiting request was cancelled or denied",
    );
  return issuedLocally
    ? consumeLocalGrant(state, payload, input.operation)
    : consumeRemoteGrant(state, payload, input.operation);
}

export function isCarryoverRequestRevoked(directory: string, requestId: string): boolean {
  return states.get(directory)?.revokedRequests.has(requestId) ?? false;
}

/** Cancels/denies a waiting request: pending proposals and all grants become unusable. */
export function revokeCarryoverAuthority(directory: string, requestId: string): void {
  const state = stateFor(directory);
  state.revokedRequests.add(requestId);
  state.proposals.delete(requestId);
  for (const grant of state.grants.values())
    if (grant.payload.requestId === requestId) grant.revoked = true;
}

/** Pins one issuer public key (mode 0600) so another daemon can verify signed grants. */
export async function trustCarryoverIssuer(
  directory: string,
  host: string,
  publicKey: string,
): Promise<void> {
  const path = join(directory, CARRYOVER_GRANT_TRUST_FILE);
  const existing = await trustedIssuerKeys(directory);
  existing.set(host.trim(), publicKey.trim());
  await mkdir(directory, { recursive: true, mode: 0o700 });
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

export function clearCarryoverGrants(directory?: string): void {
  if (!directory) {
    states.clear();
    return;
  }
  states.delete(directory);
}
