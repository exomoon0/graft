// Local half of `graft tab send --to <remote>`: read the selected tabs from the local Chrome, keep
// only http(s) URLs/titles/groups, collect public site abilities and notes for those domains, and
// drop anything secret-named or credential-looking before the remote daemon ever sees it. No
// cookies, passwords, keychain or browser-session storage are read here.
import {
  CoreTabReceiveRequestSchema,
  isForbiddenHandoffKey,
  isSensitiveUrlParam,
  scrubSecretText,
  type CoreTabReceiveRequest,
} from "@graft/protocol";
import {
  canonicalSite,
  listAbilities,
  publicAbility,
  readSiteFacts,
  type PublicAbility,
  type SiteNote,
} from "@browserkit/site-mapper";
import type { DaemonHost } from "./host.js";

export const TAB_COLLECT_CODE = `const tabs = await browser.tabs();
const listed = await browser.workspaces.list().catch(() => ({ groups: [] }));
return {
  tabs: tabs.map((tab) => ({
    id: tab.id,
    title: typeof tab.title === "string" ? tab.title : "",
    url: typeof tab.url === "string" ? tab.url : "",
    active: tab.active === true,
    graftUi: tab.graftUi === true,
    groupId: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
  })),
  groups: (Array.isArray(listed && listed.groups) ? listed.groups : []).map((group) => ({
    groupId: group.groupId,
    title: typeof group.title === "string" ? group.title : "",
  })),
};`;

export interface CollectedTab {
  id?: number;
  title?: string;
  url?: string;
  active?: boolean;
  graftUi?: boolean;
  groupId?: number | null;
}

export interface CollectedGroup {
  groupId: number;
  title: string;
}

export interface SelectedTab {
  url: string;
  title?: string;
  active?: boolean;
  groupId?: number;
  groupTitle?: string;
}

export interface TabSelectionOptions {
  tab?: string;
  group?: string;
}

export interface SanitizedSite {
  site: string;
  abilities: Record<string, unknown>[];
  notes: { kind: string; key: string; value: string }[];
}

export interface TabSendBody {
  from?: string;
  profile?: string;
  tabs: CoreTabReceiveRequest["tabs"];
  sites: CoreTabReceiveRequest["sites"];
}

const MAX_TABS = 50;
const MAX_ABILITIES = 100;
const MAX_NOTES = 240;

function forbiddenKey(key: string): boolean {
  return isForbiddenHandoffKey(key);
}

/** Drops secret-named keys, scrubs strings and keeps only JSON values. */
export function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return undefined;
  if (typeof value === "string") return scrubSecretText(value).slice(0, 4000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value))
    return value
      .slice(0, 500)
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  if (typeof value !== "object") return undefined;
  return sanitizeObject(value as Record<string, unknown>, depth);
}

function sanitizeObject(value: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let droppedProperties: Set<string> | undefined;
  for (const [key, item] of Object.entries(value)) {
    if (forbiddenKey(key)) continue;
    if (key === "properties" && item && typeof item === "object" && !Array.isArray(item)) {
      const cleaned = sanitizeProperties(item as Record<string, unknown>, depth);
      out.properties = cleaned.properties;
      droppedProperties = cleaned.dropped;
      continue;
    }
    const clean = sanitizeValue(item, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  if (droppedProperties?.size && Array.isArray(out.required))
    out.required = out.required.filter(
      (item) => typeof item !== "string" || !droppedProperties?.has(item),
    );
  return out;
}

function sanitizeProperties(
  value: Record<string, unknown>,
  depth: number,
): { properties: Record<string, unknown>; dropped: Set<string> } {
  const properties: Record<string, unknown> = {};
  const dropped = new Set<string>();
  for (const [key, item] of Object.entries(value)) {
    if (forbiddenKey(key)) {
      dropped.add(key);
      continue;
    }
    const clean = sanitizeValue(item, depth + 1);
    if (clean !== undefined) properties[key] = clean;
  }
  return { properties, dropped };
}

function sensitiveQueryValue(key: string, value: string): boolean {
  return (
    isSensitiveUrlParam(key) ||
    forbiddenKey(key) ||
    scrubSecretText(key) !== key ||
    scrubSecretText(value) !== value
  );
}

function hasCredentialText(text: string): boolean {
  if (scrubSecretText(text) !== text) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    return false;
  }
  return scrubSecretText(decoded) !== decoded;
}

/**
 * Keeps an http(s) tab URL, strips credentials, fragments, auth params and signed-URL query
 * params, and refuses URLs whose remaining text still looks like a credential.
 */
export function sanitizeTabUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.username = "";
  url.password = "";
  url.hash = "";
  const sensitive = new Set<string>();
  for (const [key, value] of url.searchParams)
    if (sensitiveQueryValue(key, value)) sensitive.add(key);
  for (const key of sensitive) url.searchParams.delete(key);
  if (!url.search) url.search = "";
  const text = url.toString();
  if (hasCredentialText(text)) return undefined;
  return text.slice(0, 2048);
}

function groupIdFor(groups: readonly CollectedGroup[], wanted: string): number {
  const trimmed = wanted.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const found = groups.find((group) => group.title.trim().toLowerCase() === trimmed.toLowerCase());
  if (found) return found.groupId;
  const titles = groups.map((group) => group.title).filter(Boolean);
  const hint = titles.length ? ` Groups: ${titles.join(", ")}.` : "";
  throw new Error(`No tab group titled "${trimmed}".${hint}`);
}

function selectedByOption(
  tabs: readonly CollectedTab[],
  groups: readonly CollectedGroup[],
  options: TabSelectionOptions,
): CollectedTab[] {
  if (options.tab !== undefined && options.group !== undefined)
    throw new Error("Use either --tab or --group, not both.");
  if (options.tab !== undefined) {
    const id = Number(options.tab);
    if (!Number.isSafeInteger(id) || id < 0) throw new Error("--tab needs a numeric tab id.");
    const found = tabs.find((tab) => tab.id === id);
    if (!found) throw new Error(`No tab with id ${id}.`);
    return [found];
  }
  if (options.group !== undefined) {
    const groupId = groupIdFor(groups, options.group);
    return tabs.filter((tab) => tab.groupId === groupId);
  }
  const active = tabs.find((tab) => tab.active === true && !tab.graftUi);
  if (!active) throw new Error("No active tab to send.");
  return [active];
}

function tabGroupId(tab: CollectedTab): number | undefined {
  if (typeof tab.groupId !== "number") return undefined;
  if (!Number.isSafeInteger(tab.groupId) || tab.groupId < 0) return undefined;
  return tab.groupId;
}

function selectedTab(
  tab: CollectedTab,
  titles: ReadonlyMap<number, string>,
): SelectedTab | undefined {
  if (tab.graftUi) return undefined;
  const url = sanitizeTabUrl(String(tab.url ?? ""));
  if (!url) return undefined;
  const rawTitle = typeof tab.title === "string" ? tab.title.trim() : "";
  const groupId = tabGroupId(tab);
  const groupTitle = groupId === undefined ? "" : (titles.get(groupId) ?? "").trim();
  return {
    url,
    ...(rawTitle ? { title: scrubSecretText(rawTitle).slice(0, 300) } : {}),
    ...(tab.active === true ? { active: true } : {}),
    ...(groupId === undefined ? {} : { groupId }),
    ...(groupTitle ? { groupTitle: scrubSecretText(groupTitle).slice(0, 120) } : {}),
  };
}

/** Picks the active tab, one --tab id, or one --group id/title and sanitizes the result. */
export function selectTabs(
  tabs: readonly CollectedTab[],
  groups: readonly CollectedGroup[],
  options: TabSelectionOptions = {},
): SelectedTab[] {
  const chosen = selectedByOption(tabs, groups, options);
  const titles = new Map(groups.map((group) => [group.groupId, group.title]));
  const out: SelectedTab[] = [];
  for (const tab of chosen) {
    const selected = selectedTab(tab, titles);
    if (selected) out.push(selected);
  }
  if (!out.length) throw new Error("No http(s) tab selected to send.");
  return out.slice(0, MAX_TABS);
}

/** Public ability face only: no way code, recorded values, cookies or secret-named fields. */
export function sanitizePublicAbility(ability: PublicAbility): Record<string, unknown> | undefined {
  const name = scrubSecretText(ability.name ?? "")
    .trim()
    .slice(0, 160);
  const site = scrubSecretText(ability.site ?? "")
    .trim()
    .slice(0, 200);
  const digest = scrubSecretText(ability.digest ?? "")
    .trim()
    .slice(0, 200);
  if (!name || !site || !digest) return undefined;
  const out: Record<string, unknown> = {
    name,
    site,
    effect: ability.effect,
    inputs: sanitizeValue(ability.inputs) ?? {},
    ways: ability.ways.map((way) => scrubSecretText(way).slice(0, 40)).slice(0, 20),
    digest,
  };
  if (ability.description) out.description = scrubSecretText(ability.description).slice(0, 2000);
  if (ability.outputs) out.outputs = sanitizeValue(ability.outputs);
  if (ability.preconditions !== undefined) out.preconditions = sanitizeValue(ability.preconditions);
  if (ability.writes) out.writes = sanitizeValue(ability.writes);
  return out;
}

function sanitizeNote(note: SiteNote): { kind: string; key: string; value: string } | undefined {
  const key = scrubSecretText(note.key).trim().slice(0, 40);
  const value = scrubSecretText(note.value).trim().slice(0, 240);
  if (!key || !value || forbiddenKey(key) || isSensitiveUrlParam(key)) return undefined;
  return { kind: note.kind, key, value };
}

function siteOfUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return canonicalSite(url.hostname) || undefined;
  } catch {
    return undefined;
  }
}

/** Reads public abilities and site notes for the domains in the selected tabs. */
export async function collectSiteCapabilities(
  tabs: readonly { url: string }[],
): Promise<SanitizedSite[]> {
  const sites = [...new Set(tabs.map((tab) => siteOfUrl(tab.url)).filter(Boolean))] as string[];
  const out: SanitizedSite[] = [];
  for (const site of sites.slice(0, 50)) {
    const abilities = (await listAbilities(site).catch(() => []))
      .slice(0, MAX_ABILITIES)
      .map(publicAbility)
      .map(sanitizePublicAbility)
      .filter((ability): ability is Record<string, unknown> => !!ability);
    const notes = (await readSiteFacts(site).catch(() => []))
      .slice(0, MAX_NOTES)
      .map(sanitizeNote)
      .filter((note): note is { kind: string; key: string; value: string } => !!note);
    if (abilities.length || notes.length) out.push({ site, abilities, notes });
  }
  return out;
}

/** Builds the exact request body and validates it against the protocol schema before sending. */
export function buildTabSendBody(input: {
  from?: string;
  profile?: string;
  tabs: SelectedTab[];
  sites: SanitizedSite[];
}): TabSendBody {
  const from = input.from ? scrubSecretText(input.from).trim().slice(0, 120) : undefined;
  const profile = input.profile
    ? scrubSecretText(input.profile).trim().slice(0, 80) || undefined
    : undefined;
  const requestId = "00000000-0000-4000-8000-000000000000";
  const parsed = CoreTabReceiveRequestSchema.parse({
    kind: "core.tab.receive",
    requestId,
    ...(from ? { from } : {}),
    ...(profile ? { profile } : {}),
    tabs: input.tabs,
    sites: input.sites,
  });
  return {
    ...(parsed.from ? { from: parsed.from } : {}),
    ...(parsed.profile ? { profile: parsed.profile } : {}),
    tabs: parsed.tabs,
    sites: parsed.sites,
  };
}

export interface TabSendPreview {
  tabs: TabSendBody["tabs"];
  sites: TabSendBody["sites"];
  summary: { tabs: number; abilities: number; notes: number };
}

/** The sanitized preview shown before sending (`--preview`); no secret or executable data. */
export function tabSendPreview(input: {
  from?: string;
  tabs: SelectedTab[];
  sites: SanitizedSite[];
}): TabSendPreview {
  const body = buildTabSendBody(input);
  return {
    tabs: body.tabs,
    sites: body.sites,
    summary: {
      tabs: body.tabs.length,
      abilities: body.sites.reduce((total, site) => total + site.abilities.length, 0),
      notes: body.sites.reduce((total, site) => total + site.notes.length, 0),
    },
  };
}

/** Reads tabs and group titles from the local Chrome through the daemon's browser executor. */
export async function collectLocalTabs(
  host: DaemonHost,
): Promise<{ tabs: CollectedTab[]; groups: CollectedGroup[] }> {
  const value = (await host.runInBrowser(TAB_COLLECT_CODE, { session: "tab-send" })) as
    { tabs?: unknown; groups?: unknown } | undefined;
  return {
    tabs: Array.isArray(value?.tabs) ? (value.tabs as CollectedTab[]) : [],
    groups: Array.isArray(value?.groups)
      ? (value.groups as CollectedGroup[]).filter(
          (group) => typeof group?.groupId === "number" && typeof group?.title === "string",
        )
      : [],
  };
}
