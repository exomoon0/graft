// Build on request: "make me an ability for X". An agent does the task once in a background tab
// while every request is recorded (a write runs in dry run, so nothing reaches the site), the API
// is rebuilt from the recording, and one model turn writes the ability from the recorded
// operations and the steps that worked. Saving runs the caller-contract checks and a read runs its
// own test cases; a failure goes back to the model, twice at most. When the site cannot do the
// task, the answer names why instead of saving something that half works.

import { saveAbility, testAbility, type Ability } from "./abilities.js";
import type { AbilityTestReport } from "./ability-contract.js";
import { buildDeadlineMs } from "./deadline.js";
import { modelSummary, performFlow, requireModel, type ModelLike } from "./agent.js";
import { failureKind } from "./explore.js";
import { siteName, siteStartUrl } from "./registry.js";
import type { Bridge } from "./runtime/bridge.js";
import { rebuild } from "./workflow.js";

export type BlockedReason =
  "site_lacks_capability" | "signed_out" | "bot_wall" | "needs_user" | "site_broken";

export interface BuildOptions {
  model?: ModelLike;
  bridge?: () => Promise<Bridge>;
  /** read (default) or write. A write is performed in dry run while it is learned. */
  kind?: "read" | "write";
  /** The ability's name; the model picks one when absent. */
  name?: string;
  /** Example inputs, such as {"q": "tea"}. */
  example?: Record<string, unknown>;
  maxSteps?: number;
  foreground?: boolean;
  /** The caller gave up (chat Stop, chat budget spent): the flow stops and its tab closes. */
  signal?: AbortSignal;
}

export interface BuildResult {
  site: string;
  saved?: string;
  kind?: "read" | "write";
  warnings?: string[];
  tests?: AbilityTestReport;
  blocked?: { reason: BlockedReason; why: string };
  /** The build ran out of time or was stopped before saving anything. */
  stopped?: { why: string };
  summary?: string;
}

const ATTEMPTS = 3;

const WRITER_PROMPT = `You write one saved ability (a JSON object) for a website, from the API operations recorded while an agent did the task and from the browser steps that worked. Answer with JSON only, no prose, either:
{"name", "description", "kind": "read"|"write", "inputs": JSON Schema, "outputs": JSON Schema of the result, "ways": [...], "tests": [{"inputs", "expect"}], "options": {"checks": [...], "readBack": {...}}}
or, when the site cannot do the task: {"blocked": "site_lacks_capability"|"signed_out"|"bot_wall"|"needs_user"|"site_broken", "why": "..."}.
Ways run in order; put the API first and a page script second as a fallback:
- {"kind":"api","operation":"<operation id>","params":{"q":"{{inputs.q}}"}} or {"kind":"api","operations":[{"operation","params"}...],"commit":<index of the step that applies a write>}; a later step can use "{{last.field}}".
- {"kind":"script","runtime":"page","code":"async (page, bu, inputs) => { ...; return value; }"} built from the steps that worked, with inputs in place of the literal values.
Rules: every input must appear in some way (or its description starts "By design:"). Name inputs like the site's own identifiers and option values. A read gets at least two tests whose inputs ask different questions (another item or date, not the same value with spaces or case changed); "expect" holds values the result must contain. Add options.checks [{"input","field","op": "eq"|"lt"|"lte"|"gt"|"gte"|"contains"}] for every filter input, so an ignored filter fails loudly. A write gets options.readBack {"ability": "<a read ability name>", "inputs", "expect"} when such a read exists. Never invent operation ids. Do not add a confirmation. Result checks (a non-empty list, a non-null field, a format pattern) are derived when the ability is saved and run every time. A way that is not GET, HEAD or OPTIONS is saved as a write even if you mark the ability read, unless the operation is classified as a read (a search or query POST is a read); a suspected step stays a note and does not change the kind.`;

function taskBrief(task: string, kind: "read" | "write"): string {
  return kind === "write"
    ? `Do this task through the site's normal UI: ${task}\nThis tab is in dry run: requests that would change something are blocked and only recorded, so complete the whole task including its final submit button, with harmless values where the task gives none. Never enter payment card details or passwords. Close pop-ups and cookie banners.`
    : `Do this task through the site's normal UI: ${task}\nLook around only; do not buy, book, post, send, delete or change settings. Close pop-ups and cookie banners. Try it twice with different values if the task takes a search term, filter or option.`;
}

function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("the answer held no JSON object");
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
}

function replyText(reply: { content: unknown[] }): string {
  return reply.content
    .map((part) =>
      (part as { type?: string; text?: string }).type === "text"
        ? ((part as { text?: string }).text ?? "")
        : "",
    )
    .join("");
}

function blockedFrom(value: Record<string, unknown>): BuildResult["blocked"] | undefined {
  if (typeof value.blocked !== "string") return undefined;
  return { reason: value.blocked as BlockedReason, why: String(value.why ?? "") };
}

function abilityFrom(value: Record<string, unknown>, site: string, options: BuildOptions): Ability {
  const now = new Date().toISOString();
  return {
    ...(value as Partial<Ability>),
    name: options.name ?? String(value.name ?? ""),
    site,
    kind: options.kind ?? (value.kind === "write" ? "write" : "read"),
    inputs: (value.inputs as Ability["inputs"]) ?? {},
    ways: (value.ways as Ability["ways"]) ?? [],
    options: (value.options as Ability["options"]) ?? {},
    stats: { runs: 0, failures: 0 },
    createdBy: "agent",
    createdAt: now,
    updatedAt: now,
  } as Ability;
}

/** One write-save-test round; returns the result, or the error the model should fix. */
async function attempt(
  value: Record<string, unknown>,
  site: string,
  options: BuildOptions,
): Promise<{ done: BuildResult } | { retry: string }> {
  const blocked = blockedFrom(value);
  if (blocked) return { done: { site, blocked } };
  try {
    const draft = abilityFrom(value, site, options);
    const saved = await saveAbility(draft, {
      breaking: true,
      ...(options.example ? { demonstration: { inputs: options.example } } : {}),
      ...(draft.kind === "read" && draft.tests?.length ? { test: true } : {}),
    });
    const ability = saved.ability;
    if (ability.kind === "write")
      return { done: { site, saved: ability.name, kind: "write", warnings: saved.warnings } };
    const tests = saved.tests ?? (await testAbility(site, ability.name));
    if (!tests.ok && tests.cases.length)
      return { retry: `Saved ${ability.name}, but its tests failed: ${JSON.stringify(tests)}` };
    return { done: { site, saved: ability.name, kind: "read", warnings: saved.warnings, tests } };
  } catch (error) {
    return { retry: error instanceof Error ? error.message : String(error) };
  }
}

async function writeAbility(
  model: ModelLike,
  site: string,
  context: string,
  options: BuildOptions,
  clock: BuildClock,
): Promise<BuildResult> {
  const messages: Record<string, unknown>[] = [];
  messages.push({ role: "user", content: context, timestamp: Date.now() });
  let last = "";
  for (let round = 0; round < ATTEMPTS; round++) {
    const reply = await completeBeforeStop(model, messages, clock);
    if (!reply) return stoppedResult(site, clock);
    let outcome: { done: BuildResult } | { retry: string };
    try {
      outcome = await attempt(parseJson(replyText(reply)), site, options);
    } catch (error) {
      outcome = { retry: error instanceof Error ? error.message : String(error) };
    }
    if ("done" in outcome) return outcome.done;
    last = outcome.retry;
    messages.push({
      role: "user",
      content: `Fix this and answer with the whole JSON again: ${last}`,
      timestamp: Date.now(),
    });
  }
  return {
    site,
    blocked: { reason: "site_broken", why: `no working ability after ${ATTEMPTS} tries: ${last}` },
  };
}

/** One writer turn, or undefined the moment the build is stopped: a model call cannot be cancelled. */
async function completeBeforeStop(
  model: ModelLike,
  messages: Record<string, unknown>[],
  clock: BuildClock,
): Promise<({ content: unknown[] } & Record<string, unknown>) | undefined> {
  if (clock.signal.aborted) return undefined;
  const stopped = new Promise<undefined>((resolve) => {
    clock.signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  return Promise.race([
    model.complete({ systemPrompt: WRITER_PROMPT, messages: messages as never, tools: [] }),
    stopped,
  ]);
}

function blockedKind(message: string): BlockedReason {
  const kind = failureKind(message);
  if (kind === "challenged") return "bot_wall";
  if (kind === "signed-out") return "signed_out";
  return "site_broken";
}

/** One build's end-to-end budget plus the caller's own abort (a chat Stop, a chat budget). */
interface BuildClock {
  signal: AbortSignal;
  /** The budget expired rather than the caller stopping it. */
  timedOut: () => boolean;
  done: () => void;
}

function buildClock(signal: AbortSignal | undefined, deadlineMs: number): BuildClock {
  const controller = new AbortController();
  let expired = false;
  const seconds = Math.round(deadlineMs / 1000);
  const timer = setTimeout(() => {
    expired = true;
    controller.abort(new Error(`the build took longer than ${seconds}s`));
  }, deadlineMs);
  const onParent = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onParent, { once: true });
  if (signal?.aborted) controller.abort(signal.reason);
  return {
    signal: controller.signal,
    timedOut: () => expired,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParent);
    },
  };
}

/**
 * A build that ran out of time (or was stopped) saves nothing and says so, so the agent can finish
 * the task in the page or call build again instead of waiting on a turn that never ends.
 */
function stoppedResult(site: string, clock: BuildClock): BuildResult {
  const why = clock.timedOut()
    ? "the build ran past its time budget, so it stopped and closed its tab; do the task in the page with browser_code, or call build again with a narrower goal"
    : "the build was stopped before it saved anything; its tab was closed";
  return { site, stopped: { why } };
}

async function flowOptions(
  site: string,
  name: string,
  model: ModelLike,
  options: BuildOptions,
  signal: AbortSignal,
) {
  const startUrl = await siteStartUrl(site);
  return {
    model,
    maxSteps: options.maxSteps ?? 30,
    session: `site-to-api-build-${name}`,
    foreground: options.foreground === true,
    quiet: true,
    startUrl,
    signal,
    ...(options.kind === "write" ? { dryRun: true } : {}),
    ...(options.bridge ? { bridge: options.bridge } : {}),
  };
}

/** Builds one ability for a task on a site; see the file comment. */
export async function buildAbility(
  site: string,
  task: string,
  options: BuildOptions = {},
): Promise<BuildResult> {
  const name = siteName(site);
  const model = requireModel(options.model);
  const kind = options.kind ?? "read";
  const clock = buildClock(options.signal, buildDeadlineMs());
  try {
    return await runBuild(site, name, task, kind, model, options, clock);
  } finally {
    clock.done();
  }
}

async function runBuild(
  site: string,
  name: string,
  task: string,
  kind: "read" | "write",
  model: ModelLike,
  options: BuildOptions,
  clock: BuildClock,
): Promise<BuildResult> {
  // A chat stopped before it asked must not open a tab at all.
  if (clock.signal.aborted) return stoppedResult(name, clock);
  let flow;
  try {
    flow = await performFlow(
      name,
      taskBrief(task, kind),
      await flowOptions(site, name, model, options, clock.signal),
    );
  } catch (error) {
    if (clock.signal.aborted) return stoppedResult(name, clock);
    const message = error instanceof Error ? error.message : String(error);
    return { site: name, blocked: { reason: blockedKind(message), why: message } };
  }
  if (clock.signal.aborted) return stoppedResult(name, clock);
  const built = await rebuild(name);
  if (clock.signal.aborted) return stoppedResult(name, clock);
  const context = [
    `Site: ${name}`,
    `Task: ${task}`,
    `Kind: ${kind}${options.name ? `\nName: ${options.name}` : ""}`,
    options.example ? `Example inputs: ${JSON.stringify(options.example)}` : "",
    `What the agent reported: ${flow.summary}`,
    `Recorded operations:\n${modelSummary(built.model) || "(none: use a page script way)"}`,
    `Browser steps that worked, in order:\n${flow.steps.join("\n---\n").slice(0, 20_000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const written = await writeAbility(model, name, context, options, clock);
  return "stopped" in written ? written : { ...written, summary: flow.summary };
}
