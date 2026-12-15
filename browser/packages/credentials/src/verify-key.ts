// Live credential verification: present a captured (or caller-supplied) secret to a verify
// endpoint from the daemon, so the key itself never enters agent code, a transcript or a log.
// The answer is sanitized status only — ok, unauthorized, forbidden, or an error kind with the
// latency — never the response body, headers or a reflected value.
import { capturedSecret, scrubCapturedText } from "./secret-vault.js";
import { scrubVaultText } from "./vault-cli.js";

export type VerifyKeyStatus = "ok" | "unauthorized" | "forbidden" | "error" | "not-found";

export interface VerifyKeyResult {
  status: VerifyKeyStatus;
  /** HTTP status when the endpoint answered; absent on a transport error or unknown handle. */
  httpStatus?: number;
  latencyMs: number;
  /** Generic, secret-free reason for an error result. */
  reason?: string;
}

export interface VerifyKeyOptions {
  /** Reads the secret for a handle. Defaults to the captured-secret vault. Host-bound only. */
  resolveSecret?: (handle: string) => string | undefined;
  /** Transport override for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Authorization scheme to present. Default "Bearer". */
  scheme?: string;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function loopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function assertVerifyUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("INVALID_INPUT: verify URL must be an absolute http(s) URL");
  }
  const loopback = loopbackHost(url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error("INVALID_INPUT: verify URL must be https (http only on loopback)");
  if (url.username || url.password)
    throw new Error("INVALID_INPUT: verify URL must not carry credentials");
  return url;
}

/** Tests a secret value directly against a verify endpoint, host-bound. The value is never echoed. */
export async function verifySecretValue(
  secret: string,
  verifyUrl: string,
  options: VerifyKeyOptions = {},
): Promise<VerifyKeyResult> {
  const url = assertVerifyUrl(verifyUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `${options.scheme ?? "Bearer"} ${secret}` },
      signal: controller.signal,
      redirect: "manual",
    });
    const latencyMs = Math.max(0, Math.round(now() - started));
    if (response.status >= 200 && response.status < 300)
      return { status: "ok", httpStatus: response.status, latencyMs };
    if (response.status === 401)
      return { status: "unauthorized", httpStatus: response.status, latencyMs };
    if (response.status === 403)
      return { status: "forbidden", httpStatus: response.status, latencyMs };
    return {
      status: "error",
      httpStatus: response.status,
      latencyMs,
      reason: `endpoint answered ${response.status}`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(now() - started));
    const aborted =
      controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      latencyMs,
      reason: scrubVaultText(aborted ? "verify request timed out" : detail, [secret]),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies the secret stored under `handle` (a captured secret by default) against `verifyUrl`.
 * An unknown handle is a not-found result, never an exception carrying the handle's secret.
 */
export async function verifyKey(
  handle: string,
  verifyUrl: string,
  options: VerifyKeyOptions = {},
): Promise<VerifyKeyResult> {
  const secret = options.resolveSecret
    ? options.resolveSecret(handle)
    : capturedSecret(handle)?.value;
  if (!secret) return { status: "not-found", latencyMs: 0 };
  const result = await verifySecretValue(secret, verifyUrl, options);
  if (result.reason) result.reason = scrubCapturedText(result.reason);
  return result;
}
