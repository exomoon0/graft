// Captured API keys and tokens: a secret read from the page DOM goes straight here (bound to
// the page's registrable domain) and is never returned to agent code, logged, or written to
// disk by this module. It exists so a later host-bound step (verifyKey) can present it without
// the model ever holding it, and so scrubCapturedText can strip it from anything that would
// otherwise reach a transcript. Memory only: a daemon restart drops captures rather than
// keeping minted keys at rest in a Graft-owned file.
import { hostOf, registrableDomainOf } from "./match.js";
import { scrubVaultText } from "./vault-cli.js";

export interface CapturedSecret {
  /** Caller-facing name for the capture; carries no secret material. */
  handle: string;
  /** The page host (www-stripped) the secret was captured on. */
  host: string;
  /** The registrable domain the capture is bound to. */
  registrableDomain: string;
  name: string;
  capturedAt: number;
  value: string;
}

/** What a capture returns to the caller: handle and site only, never the value. */
export interface CapturedSecretRef {
  handle: string;
  name: string;
  host: string;
  registrableDomain: string;
}

const captured = new Map<string, CapturedSecret>();
const HANDLE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function slug(value: string): string {
  const clean = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return clean || "secret";
}

/**
 * Stores a DOM-captured secret under a handle bound to the page's registrable domain. The
 * default handle names the site and the caller's label (`example.com:api-key`); a caller may
 * pass its own handle. Returns the reference only — the value stays in the vault.
 */
export function captureSecret(input: {
  url: string;
  value: string;
  name?: string;
  handle?: string;
  now?: () => number;
}): CapturedSecretRef {
  const host = hostOf(input.url);
  if (!host) throw new Error("INVALID_TARGET: capture needs an http(s) page");
  const value = input.value;
  if (!value) throw new Error("INVALID_INPUT: capture needs a value");
  const name = slug(input.name ?? "secret");
  const registrableDomain = registrableDomainOf(host) ?? host;
  const handle =
    input.handle && HANDLE_SHAPE.test(input.handle) ? input.handle : `${registrableDomain}:${name}`;
  captured.set(handle, {
    handle,
    host,
    registrableDomain,
    name,
    capturedAt: input.now?.() ?? Date.now(),
    value,
  });
  return { handle, name, host, registrableDomain };
}

/** The vault's own read of a capture, for host-bound steps. Undefined for an unknown handle. */
export function capturedSecret(handle: string): CapturedSecret | undefined {
  return captured.get(handle);
}

/** Handles on file (never values), oldest first. */
export function capturedHandles(): CapturedSecretRef[] {
  return [...captured.values()].map(({ handle, name, host, registrableDomain }) => ({
    handle,
    name,
    host,
    registrableDomain,
  }));
}

/** Drops one capture. True when it existed. */
export function forgetCapturedSecret(handle: string): boolean {
  return captured.delete(handle);
}

/** Every captured value, for scrubbing. Host-bound callers only. */
export function capturedValues(): string[] {
  return [...captured.values()].map((entry) => entry.value);
}

/**
 * Removes every captured secret (in its common encodings, via scrubVaultText) plus token-shaped
 * text from anything headed for a model-facing transcript, log or answer.
 */
export function scrubCapturedText(text: string): string {
  return scrubVaultText(text, capturedValues());
}

/** Test hook: drops every capture. */
export function clearCapturedSecrets(): void {
  captured.clear();
}
