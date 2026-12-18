import {
  checkMappedReadGrant,
  DEFAULT_MAX_ARRAY_ITEMS,
  DEFAULT_MAX_STRING_LENGTH,
  liveMappedReadGrants,
  loadMappedReadGrants,
  resolveTrustedPrincipal,
  type MappedReadGrant,
  type ParamBound,
  type ParamBounds,
} from "@graft/location";
import {
  resolveExplicitBrowser,
  type ConnectedBrowser,
  type ResolvedBrowser,
} from "./browser-selection.js";

// `graft mcp --mapped-read` (alias `--tools mapped`): the restricted mapped-read surface.
// It lists and runs ONLY the mapped read operations granted to the server's trusted
// principal (operator-configured: GRAFT_GRANT_PRINCIPAL / grant-principal.json beside the
// grant store / GRAFT_GRANT_USER — never a caller-supplied argument), and nothing else:
// no browser_code, tabs, eval or any other arbitrary browser tool is listed or callable.
// Every call re-reads the grant store, re-checks the operation is still a read, and
// validates parameters against the grant's bounds before anything runs.

type Json = Record<string, unknown>;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** Argument keys that name a principal. On this surface they are spoof attempts, never auth. */
export const PRINCIPAL_ARG_KEYS = [
  "user",
  "principal",
  "username",
  "callerUser",
  "asUser",
  "trustedPrincipal",
  "grantUser",
] as const;

export interface MappedReadDeps {
  /**
   * Runs one granted mapped operation (production: mapped-call's callMappedOperation). The
   * resolved browser identity from the gate above is passed through so execution runs scoped
   * to that profile; undefined only when no browser gate is configured (legacy fake deps).
   */
  runOperation: (
    site: string,
    operation: string,
    params: Json,
    browser?: ResolvedBrowser | undefined,
  ) => Promise<unknown>;
  /** The operation's current effect, server-side; anything but "read" refuses the call. */
  effectOf?: ((site: string, operation: string) => Promise<string> | string) | undefined;
  /** Trusted principal: fixed string, a resolver, or (default) operator config resolution. */
  trustedPrincipal?: string | (() => Promise<string> | string) | undefined;
  dataDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  now?: (() => number) | undefined;
  /**
   * Operator-configured explicit browser for mapped calls (never a tool argument: a caller
   * naming a browser does not get to choose the account). With `connectedBrowsers` set,
   * every call re-resolves it and refuses — without running anything — when the browser is
   * disconnected, unknown or ambiguous (no silent fallback to another Chrome).
   */
  browser?: string | undefined;
  connectedBrowsers?: (() => Promise<readonly ConnectedBrowser[]>) | undefined;
  /** A server-owned immutable target, checked against the live connection on each call. */
  boundBrowser?: (() => Promise<ResolvedBrowser>) | undefined;
}

function slug(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "item";
}

/** The one tool name a mapped-read grant gets on the restricted surface. */
export function mappedReadToolName(site: string, operation: string): string {
  return `mapped_read__${slug(site)}__${slug(operation)}`;
}

function errorResult(text: string): Json {
  return { content: [{ type: "text", text }], isError: true };
}

function stringSchema(bound: ParamBound, bounds: ParamBounds): Json {
  return {
    type: "string",
    maxLength: bound.maxLength ?? bounds.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
    ...(bound.allowedValues ? { enum: bound.allowedValues } : {}),
  };
}

function numberSchema(bound: ParamBound): Json {
  return {
    type: "number",
    ...(bound.min !== undefined ? { minimum: bound.min } : {}),
    ...(bound.max !== undefined ? { maximum: bound.max } : {}),
    ...(bound.allowedValues ? { enum: bound.allowedValues } : {}),
  };
}

function arrayItemSchema(bound: ParamBound, bounds: ParamBounds): Json {
  if (bound.itemType === "number")
    return {
      type: "number",
      ...(bound.itemMin !== undefined ? { minimum: bound.itemMin } : {}),
      ...(bound.itemMax !== undefined ? { maximum: bound.itemMax } : {}),
    };
  if (bound.itemType === "boolean") return { type: "boolean" };
  return {
    type: "string",
    maxLength: bound.itemMaxLength ?? bounds.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
  };
}

function arraySchema(bound: ParamBound, bounds: ParamBounds): Json {
  return {
    type: "array",
    maxItems: bound.maxItems ?? bounds.maxArrayItems ?? DEFAULT_MAX_ARRAY_ITEMS,
    items: arrayItemSchema(bound, bounds),
  };
}

function paramSchema(bound: ParamBound, bounds: ParamBounds): Json {
  const type = bound.type ?? "string";
  if (type === "number") return numberSchema(bound);
  if (type === "boolean") return { type: "boolean" };
  if (type === "array") return arraySchema(bound, bounds);
  return stringSchema(bound, bounds);
}

/** Tool descriptors for a set of grants: one per granted operation, bounded params only. */
export function mappedReadToolsForGrants(grants: readonly MappedReadGrant[]): Json[] {
  return [...grants]
    .sort((a, b) => a.site.localeCompare(b.site) || a.operation.localeCompare(b.operation))
    .map((grant) => {
      const properties: Json = {};
      for (const key of grant.paramBounds.allowedKeys)
        properties[key] = paramSchema(grant.paramBounds.params?.[key] ?? {}, grant.paramBounds);
      return {
        name: mappedReadToolName(grant.site, grant.operation),
        description:
          `Mapped read operation ${grant.operation} on ${grant.site} (read-only, granted to this server's principal). ` +
          `Parameters are bounded by the grant; extra or out-of-bounds parameters are refused.`,
        inputSchema: { type: "object", properties, additionalProperties: false },
        annotations: READ_ONLY,
      };
    });
}

/** The trusted principal for this server: operator config only, never tool arguments. */
export async function resolveMappedPrincipal(deps: MappedReadDeps): Promise<string> {
  if (typeof deps.trustedPrincipal === "string") return deps.trustedPrincipal;
  if (typeof deps.trustedPrincipal === "function") return deps.trustedPrincipal();
  return resolveTrustedPrincipal(deps.dataDir, deps.env ?? process.env);
}

/** Tools currently granted (live, unexpired) to the trusted principal; [] when none. */
export async function mappedReadTools(deps: MappedReadDeps): Promise<Json[]> {
  let principal: string;
  try {
    principal = await resolveMappedPrincipal(deps);
  } catch {
    return [];
  }
  const grants = await liveMappedReadGrants(principal, deps.dataDir, deps.now);
  return mappedReadToolsForGrants(grants);
}

function spoofProblem(args: Json): string | undefined {
  for (const key of PRINCIPAL_ARG_KEYS)
    if (args[key] !== undefined)
      return (
        `PERMISSION_NEEDED: caller-supplied "${key}" is refused on the mapped-read surface; ` +
        `the principal is the server's operator-configured identity, never a tool argument.`
      );
  return undefined;
}

type PrincipalResult = { principal: string } | { error: string };

async function principalOrError(deps: MappedReadDeps): Promise<PrincipalResult> {
  try {
    return { principal: await resolveMappedPrincipal(deps) };
  } catch (error) {
    return {
      error: `PERMISSION_NEEDED: trusted principal could not be resolved (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}

async function effectProblem(
  grant: MappedReadGrant,
  deps: MappedReadDeps,
): Promise<string | undefined> {
  if (!deps.effectOf) return undefined;
  let effect: string;
  try {
    effect = await deps.effectOf(grant.site, grant.operation);
  } catch (error) {
    return `PERMISSION_NEEDED: ${grant.operation} on ${grant.site} was refused before running (${error instanceof Error ? error.message : String(error)}).`;
  }
  if (effect !== "read")
    return `PERMISSION_NEEDED: ${grant.operation} on ${grant.site} is ${effect}, not a read; the mapped-read surface runs reads only.`;
  return undefined;
}

async function runGranted(
  grant: MappedReadGrant,
  params: Json,
  deps: MappedReadDeps,
  browser?: ResolvedBrowser | undefined,
): Promise<unknown> {
  try {
    const result = await deps.runOperation(grant.site, grant.operation, params, browser);
    return {
      content: [
        {
          type: "text",
          text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
        },
      ],
      isError: false,
    };
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error));
  }
}

type BrowserGate = { browser: ResolvedBrowser | undefined } | { error: string };

/**
 * Resolves the explicit browser for one call, keeping the resolved identity (not just the
 * pass/fail): execution must run scoped to exactly this profile. With no connected-browser
 * source configured there is no gate and the identity stays undefined (legacy fake deps).
 */
async function browserGate(deps: MappedReadDeps): Promise<BrowserGate> {
  try {
    if (deps.boundBrowser) return { browser: await deps.boundBrowser() };
    if (!deps.connectedBrowsers) return { browser: undefined };
    return {
      browser: resolveExplicitBrowser({
        requested: deps.browser,
        connected: await deps.connectedBrowsers(),
        context: "the mapped-read surface",
      }),
    };
  } catch (error) {
    return {
      error: `BROWSER_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * The browser identity execution may run in: resolved at the gate, then re-resolved
 * immediately before execution, so a browser that disconnected (or was replaced) between the
 * grant check and now refuses here, and a changed identity never runs.
 */
async function browserForExecution(deps: MappedReadDeps): Promise<BrowserGate> {
  const gate = await browserGate(deps);
  if ("error" in gate) return gate;
  const rechecked = await browserGate(deps);
  if ("error" in rechecked) return rechecked;
  if (gate.browser && rechecked.browser && gate.browser.identity !== rechecked.browser.identity)
    return {
      error:
        `BROWSER_UNAVAILABLE: the browser for the mapped-read surface changed between authorization ` +
        `and execution (${gate.browser.identity} -> ${rechecked.browser.identity}); refusing to run.`,
    };
  return { browser: rechecked.browser ?? gate.browser };
}

function resolveGrant(
  grants: readonly MappedReadGrant[],
  principal: string,
  name: string,
  exact?: { site: string; operation: string },
): MappedReadGrant | undefined {
  const matches = grants.filter(
    (candidate) =>
      candidate.user === principal &&
      (exact
        ? candidate.site === exact.site && candidate.operation === exact.operation
        : mappedReadToolName(candidate.site, candidate.operation) === name),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Runs one tool call on the restricted surface. Anything that is not a currently granted
 * mapped read operation for the trusted principal — every arbitrary browser tool included —
 * is refused without running anything.
 */
export async function mappedReadCall(
  name: string,
  args: Json = {},
  deps: MappedReadDeps,
  exact?: { site: string; operation: string },
): Promise<unknown> {
  const spoofed = spoofProblem(args);
  if (spoofed) return errorResult(spoofed);
  const resolved = await principalOrError(deps);
  if (!("principal" in resolved)) return errorResult(resolved.error);
  const all = await loadMappedReadGrants(deps.dataDir);
  const grant = resolveGrant(all, resolved.principal, name, exact);
  if (!grant)
    return errorResult(
      `${name} is not available: the mapped-read surface lists only granted mapped read operations for this server's principal, and no browser tools.`,
    );
  const effect = deps.effectOf ? "read" : undefined;
  const refused = await effectProblem(grant, deps);
  if (refused) return errorResult(refused);
  const input = {
    trustedPrincipal: resolved.principal,
    site: grant.site,
    operation: grant.operation,
    params: args,
    ...(effect !== undefined ? { effect } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  } as const;
  const precheck = await checkMappedReadGrant(input, deps.dataDir);
  if (!precheck.ok)
    return errorResult(
      `PERMISSION_NEEDED: ${precheck.operation} on ${precheck.site} for principal "${precheck.trustedPrincipal}" is not granted (${precheck.code}: ${precheck.reason}). Grant it with: ${precheck.hint}`,
    );
  const execution = await browserForExecution(deps);
  if ("error" in execution) return errorResult(execution.error);
  // Browser resolution can take time. Re-read the live grant at its dispatch boundary.
  const check = await checkMappedReadGrant(input, deps.dataDir);
  if (!check.ok)
    return errorResult(
      `PERMISSION_NEEDED: the grant changed before dispatch (${check.code}: ${check.reason}).`,
    );
  return runGranted(grant, check.params, deps, execution.browser);
}
