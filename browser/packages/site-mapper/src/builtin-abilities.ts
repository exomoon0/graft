// Abilities Graft ships with, on sites everyone uses: make or edit an image with Gemini, ask Gemini about a video, read an X thread, research X.
// They are ordinary abilities (listed, run with site.run, shown on the site page); their code is
// written for each call from the inputs, so a prompt is never spliced into code by hand. A
// stored ability with the same name replaces the built-in one.

import type { Ability, AbilityWayScript } from "./abilities.js";
import { PROVIDERS, imagePrompt, imageScript, uiScript, youtubePrompt } from "./providers.js";
import { xResearchCode, xThreadCode } from "./builtin-x.js";
import { CLIENT_BUILTINS } from "./builtin-clients.js";
import { PLAYBOOKS, playbookFor, playbookUrl } from "./builtin-playbooks.js";
import { canonicalSite } from "./registry.js";

type Inputs = Record<string, unknown>;

interface Builtin {
  site: string;
  name: string;
  description: string;
  inputs: Record<string, unknown>;
  required: string[];
  outputs?: Record<string, unknown>;
  /** A built-in that changes the site (default read). */
  kind?: "write";
  /** Matches team hosts too (acme.atlassian.net). */
  anySubdomain?: boolean;
  /** Browser code: an async (page, bu, args) => result function, for these inputs on this host. */
  code: (inputs: Inputs, host: string) => string;
}

const ANSWER = {
  type: "object",
  properties: {
    text: { type: "string" },
    conversation: { type: "string" },
    applied: { type: "array" },
    skipped: { type: "array" },
  },
};

function imageCode(inputs: Inputs, edit: boolean): string {
  const prompt = String(inputs.prompt ?? "").trim();
  if (!prompt) throw new Error("INVALID_INPUT: needs a prompt");
  const images = Array.isArray(inputs.images) ? inputs.images.map(String) : [];
  if (edit && !images.length)
    throw new Error("INVALID_INPUT: edit_image needs images (workspace files or URLs)");
  const out = typeof inputs.out === "string" ? inputs.out : "gemini-image.png";
  const ratio =
    typeof inputs.aspectRatio === "string" ? ` Aspect ratio ${inputs.aspectRatio}.` : "";
  const text = imagePrompt(prompt + ratio, { edit, images });
  return `async (page) => {
  page = await browser.openTab(${JSON.stringify(PROVIDERS.gemini.chatUrl)}, { newTab: true });
  await page.waitForTimeout(1200);
  return await ${imageScript(text, { out, images, timeoutMs: 240_000 })};
}`;
}

function videoCode(inputs: Inputs): string {
  const prompt = youtubePrompt(String(inputs.url ?? ""), String(inputs.question ?? ""));
  return `async (page) => {
  page = await browser.openTab(${JSON.stringify(PROVIDERS.gemini.chatUrl)}, { newTab: true });
  await page.waitForTimeout(1200);
  const text = await ${uiScript("gemini", prompt, { timeoutMs: 240_000 })};
  return { text, conversation: await page.url() };
}`;
}

const IMAGE_INPUTS = {
  prompt: { type: "string", description: "What to make, or what to change" },
  images: { type: "array", items: { type: "string" }, description: "Workspace files or URLs" },
  aspectRatio: { type: "string", description: "For example 16:9, 1:1, 9:16" },
  out: { type: "string", description: "Workspace file name (default gemini-image.png)" },
};

const BUILTINS: Builtin[] = [
  {
    site: "gemini.google.com",
    name: "make_image",
    description: "Make an image with Gemini on the user's account; saved in the workspace.",
    inputs: IMAGE_INPUTS,
    required: ["prompt"],
    outputs: { type: "object", properties: { saved: { type: "string" } } },
    code: (inputs) => imageCode(inputs, false),
  },
  {
    site: "gemini.google.com",
    name: "edit_image",
    description: "Edit an image with Gemini (keeps its composition); saved in the workspace.",
    inputs: IMAGE_INPUTS,
    required: ["prompt", "images"],
    outputs: { type: "object", properties: { saved: { type: "string" } } },
    code: (inputs) => imageCode(inputs, true),
  },
  {
    site: "gemini.google.com",
    name: "ask_about_video",
    description: "Gemini watches a YouTube video and answers about it (with timestamps).",
    inputs: {
      url: { type: "string", description: "A YouTube link" },
      question: { type: "string", description: "What to find out (default: a summary)" },
    },
    required: ["url"],
    outputs: ANSWER,
    code: videoCode,
  },
  {
    site: "x.com",
    name: "thread",
    description:
      "Read a whole X post with its replies: X's own responses with the user's login, scrolling for more; the visible posts when those are missing.",
    inputs: {
      url: { type: "string", description: "The post's x.com link" },
      max: { type: "number", description: "Most posts to return (default 100)" },
    },
    required: ["url"],
    outputs: { type: "object", properties: { posts: { type: "array" }, via: { type: "string" } } },
    code: xThreadCode,
  },
  {
    site: "x.com",
    name: "research",
    description:
      "What X is saying about a topic, sourced: Grok searches X, every cited post is opened and checked, X search fills in when Grok has nothing. Returns verified posts; write the summary from them.",
    inputs: {
      topic: { type: "string", description: "What to research" },
      budget: { type: "number", description: "Most posts to open and check (default 8, max 25)" },
      since: { type: "string", description: "Only posts after this date (YYYY-MM-DD)" },
      latest: { type: "boolean", description: "Newest posts first in the X search fallback" },
    },
    required: ["topic"],
    outputs: {
      type: "object",
      properties: { posts: { type: "array" }, grok: { type: "string" }, unverified: {} },
    },
    code: xResearchCode,
  },
  ...CLIENT_BUILTINS,
  ...PLAYBOOKS.map(openBuiltin),
];

/** A playbook's pages as one ability: open a page of the site directly, by name. */
function openBuiltin(playbook: (typeof PLAYBOOKS)[number]): Builtin {
  return {
    site: playbook.site,
    ...(playbook.anySubdomain ? { anySubdomain: true } : {}),
    name: "open",
    description: `Open a ${playbook.site} page directly by name (${Object.keys(playbook.links).slice(0, 6).join(", ")}…), in a new tab.`,
    inputs: {
      to: { enum: Object.keys(playbook.links), description: "Which page" },
      params: { type: "object", description: "What the page address needs, e.g. {query}" },
    },
    required: ["to"],
    outputs: { type: "object", properties: { url: { type: "string" } } },
    code: (inputs, host) => {
      const found = playbookFor(host);
      const template = found?.playbook.links[String(inputs.to)];
      if (!found || !template)
        throw new Error(`INVALID_INPUT: to is one of ${Object.keys(playbook.links).join(", ")}`);
      const params = inputs.params && typeof inputs.params === "object" ? inputs.params : {};
      const url = playbookUrl(template, found.base, params as Inputs);
      return `async (page) => {
  page = await browser.openTab(${JSON.stringify(url)}, { newTab: true });
  return { url: await page.url(), opened: ${JSON.stringify(String(inputs.to))} };
}`;
    },
  };
}

function matches(builtin: Builtin, key: string): boolean {
  return builtin.site === key || Boolean(builtin.anySubdomain && key.endsWith("." + builtin.site));
}

function siteKey(site: string): string {
  return canonicalSite(site);
}

function toAbility(builtin: Builtin, key: string): Ability {
  return {
    name: builtin.name,
    site: key,
    description: builtin.description,
    kind: builtin.kind ?? "read",
    inputs: { type: "object", properties: builtin.inputs, required: builtin.required },
    ...(builtin.outputs ? { outputs: builtin.outputs } : {}),
    ways: [{ kind: "script", runtime: "page", code: "// built in: written for each call" }],
    options: {},
    stats: { runs: 0, failures: 0 },
    createdBy: "builtin",
    createdAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
  };
}

/** The built-in abilities of a site (none for most sites). */
export function builtinAbilities(site: string): Ability[] {
  const key = siteKey(site);
  return BUILTINS.filter((builtin) => matches(builtin, key)).map((builtin) =>
    toAbility(builtin, key),
  );
}

/** A built-in ability's way for these inputs: browser code that opens its own tab. */
export function builtinWay(
  site: string,
  name: string,
  inputs: Inputs,
): AbilityWayScript | undefined {
  const key = siteKey(site);
  const builtin = BUILTINS.find((item) => matches(item, key) && item.name === name);
  return builtin ? { kind: "script", runtime: "page", code: builtin.code(inputs, key) } : undefined;
}

/** Every site with built-in abilities, for listings. */
export function builtinSites(): string[] {
  return [...new Set(BUILTINS.map((builtin) => builtin.site))];
}

/** True when a built-in ability exists for the given site and name. */
export function hasBuiltinAbility(site: string, name: string): boolean {
  const key = siteKey(site);
  return BUILTINS.some((item) => matches(item, key) && item.name === name);
}

export interface BuiltinShadowInfo {
  site: string;
  name: string;
  builtin: Ability;
  override: Ability;
}

/** Detects stored abilities that shadow a built-in ability for the same site. */
export function detectBuiltinShadows(
  site: string,
  stored: readonly Ability[],
): BuiltinShadowInfo[] {
  const builtins = new Map(builtinAbilities(site).map((ability) => [ability.name, ability]));
  const shadows: BuiltinShadowInfo[] = [];
  for (const override of stored) {
    if (override.createdBy === "builtin") continue;
    const builtin = builtins.get(override.name);
    if (builtin) shadows.push({ site: builtin.site, name: override.name, builtin, override });
  }
  return shadows.sort((a, b) => a.name.localeCompare(b.name));
}
