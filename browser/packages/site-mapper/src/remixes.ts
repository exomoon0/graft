import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAbility, runAbility } from "./abilities.js";
import { abilitySlug } from "./ability-files.js";
import { registryRoot, siteName } from "./registry.js";

// Remixes: small mini-apps made of saved abilities. One remix runs several abilities (on one site
// or many) and combines their answers the way its pattern says: rows put together (aggregate),
// answers side by side (compare), one ok/failing line each (status), steps in order (action), or
// a short text summary (digest, the one a schedule sends). A remix may name a boost to show its
// answer on the page. Only an action remix may run abilities that change anything.

export const REMIX_PATTERNS = ["aggregate", "compare", "status", "action", "digest"] as const;
export type RemixPattern = (typeof REMIX_PATTERNS)[number];

export interface RemixPart {
  site: string;
  ability: string;
  args?: Record<string, unknown>;
  label?: string;
}

export interface Remix {
  name: string;
  pattern: RemixPattern;
  parts: RemixPart[];
  /** A saved boost on the first part's site that shows the answer as an overlay widget. */
  boost?: string;
  /** For digest remixes: when to send it, e.g. "daily 09:00". */
  schedule?: string;
  createdAt: string;
}

export interface RemixPartResult {
  label: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface RemixRun {
  remix: string;
  pattern: RemixPattern;
  parts: RemixPartResult[];
  view: unknown;
}

type Runner = (site: string, name: string, args: Record<string, unknown>) => Promise<unknown>;

const MAX_PARTS = 12;

export const remixDirectory = (): string => join(registryRoot(), "remixes");
const remixPath = (name: string): string => join(remixDirectory(), `${abilitySlug(name)}.json`);

export async function saveRemix(input: Omit<Remix, "createdAt">): Promise<Remix> {
  const name = input.name.trim();
  if (!abilitySlug(name)) throw new Error("INVALID_INPUT: a remix needs a name");
  if (!REMIX_PATTERNS.includes(input.pattern))
    throw new Error(`INVALID_INPUT: pattern is one of ${REMIX_PATTERNS.join(", ")}`);
  if (!input.parts.length || input.parts.length > MAX_PARTS)
    throw new Error(`INVALID_INPUT: a remix runs 1 to ${MAX_PARTS} abilities`);
  for (const part of input.parts) await checkPart(part, input.pattern);
  const remix: Remix = { ...input, name, createdAt: new Date().toISOString() };
  await mkdir(remixDirectory(), { recursive: true });
  const path = remixPath(name);
  await writeFile(`${path}.tmp`, JSON.stringify(remix, null, 2) + "\n");
  await rename(`${path}.tmp`, path);
  return remix;
}

async function checkPart(part: RemixPart, pattern: RemixPattern): Promise<void> {
  const ability = await readAbility(part.site, part.ability);
  if (!ability)
    throw new Error(`ABILITY_UNKNOWN: ${siteName(part.site)} has no ability ${part.ability}`);
  if (ability.kind === "write" && pattern !== "action")
    throw new Error(
      `INVALID_INPUT: ${part.ability} changes things on ${siteName(part.site)}; only an action remix may run it`,
    );
}

export async function readRemix(name: string): Promise<Remix | undefined> {
  try {
    return JSON.parse(await readFile(remixPath(name), "utf8")) as Remix;
  } catch {
    return undefined;
  }
}

export async function listRemixes(): Promise<Remix[]> {
  const files = await readdir(remixDirectory()).catch(() => [] as string[]);
  const remixes = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map((file) => readRemix(file.slice(0, -".json".length))),
  );
  return remixes.filter((remix): remix is Remix => !!remix);
}

export async function forgetRemix(name: string): Promise<boolean> {
  if (!(await readRemix(name))) return false;
  await rm(remixPath(name), { force: true });
  return true;
}

const defaultRunner: Runner = async (site, name, args) =>
  (await runAbility(site, name, args)) as unknown;

/** Runs a saved remix: every part (in order for an action remix), then combines the answers. */
export async function runRemix(name: string, runner: Runner = defaultRunner): Promise<RemixRun> {
  const remix = await readRemix(name);
  if (!remix) throw new Error(`NOT_FOUND: no remix ${name} (graft remix list)`);
  const one = (part: RemixPart): Promise<RemixPartResult> =>
    runPart(part, runner, remix.pattern !== "action");
  const parts: RemixPartResult[] = [];
  if (remix.pattern === "action") {
    // Steps in order; a failed step stops the rest.
    for (const part of remix.parts) {
      const result = await one(part);
      parts.push(result);
      if (!result.ok) break;
    }
  } else parts.push(...(await Promise.all(remix.parts.map(one))));
  return { remix: remix.name, pattern: remix.pattern, parts, view: combine(remix.pattern, parts) };
}

async function runPart(
  part: RemixPart,
  runner: Runner,
  retryLostTab: boolean,
): Promise<RemixPartResult> {
  const label = part.label ?? `${siteName(part.site)} ${part.ability}`;
  try {
    return { label, ok: true, data: answerOf(await runOnce(part, runner, retryLostTab, false)) };
  } catch (error) {
    return { label, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One part attempt, plus one retry when the part's tab was lost. Parallel parts share the
 * session's tab store, so one part's tab release can close a tab a sibling is using; the
 * retry re-resolves a fresh tab. An action remix never retries: a later step may already
 * have committed, and steps stop at the first failure.
 */
async function runOnce(
  part: RemixPart,
  runner: Runner,
  retryLostTab: boolean,
  retried: boolean,
): Promise<unknown> {
  try {
    return await runner(part.site, part.ability, part.args ?? {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!retryLostTab || retried || !/\bTARGET_LOST\b/.test(message)) throw error;
    return runOnce(part, runner, retryLostTab, true);
  }
}

/** A runAbility answer carries its value as result; a plain runner may hand back data or the value. */
function answerOf(run: unknown): unknown {
  if (run && typeof run === "object") {
    if ("result" in run) return (run as { result: unknown }).result;
    if ("data" in run) return (run as { data: unknown }).data;
  }
  return run;
}

export function combine(pattern: RemixPattern, parts: RemixPartResult[]): unknown {
  const ok = parts.filter((part) => part.ok);
  if (pattern === "aggregate")
    return ok.flatMap((part) =>
      (Array.isArray(part.data) ? part.data : [part.data]).map((row) =>
        row && typeof row === "object"
          ? { source: part.label, ...row }
          : { source: part.label, value: row },
      ),
    );
  if (pattern === "compare")
    return Object.fromEntries(parts.map((part) => [part.label, part.data ?? null]));
  if (pattern === "status")
    return parts.map(
      (part) => `${part.ok ? "ok" : "failing"} ${part.label}${part.error ? `: ${part.error}` : ""}`,
    );
  if (pattern === "digest")
    return parts
      .map((part) => `${part.label}: ${part.ok ? summary(part.data) : `failed (${part.error})`}`)
      .join("\n");
  return { done: ok.length, of: parts.length };
}

function summary(data: unknown): string {
  if (Array.isArray(data)) return `${data.length} item${data.length === 1 ? "" : "s"}`;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  return (text ?? "").slice(0, 200);
}
