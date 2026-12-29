import type { Operation, Pagination } from "../types.js";
import type { Member } from "./operations.js";
import { generalize, getPointer, leaves } from "./schema.js";

// Detects how an operation pages through results: cursors, offsets, page numbers or next links.
// The runtime turns detected pagination into async iterators.

const CURSOR_PARAM =
  /^(cursor|after|next|nextcursor|next_cursor|page_?token|continuation(token)?|starting_?after|start_?cursor|max_id|offset_?token|scroll_?id|marker|start_?key|nexttoken|next_token|from_?token)$/i;
const OFFSET_PARAM = /^(offset|skip|start|from|startindex|start_index)$/i;
const PAGE_PARAM = /^(page|p|pagenumber|page_?no|page_?num|pageindex|page_index|pg|pagenum)$/i;
const LIMIT_PARAM =
  /^(limit|count|size|per_?page|page_?size|first|rows|max|max_?results|num|hits_?per_?page|take)$/i;
const NEXT_KEY =
  /^(next_?cursor|end_?cursor|cursor|next_?page_?token|next_?token|continuation(_?token)?|next_?max_?id|scroll_?id|next_?marker|after|next_?key)$/i;
const NEXT_LINK = /^(next|next_?url|next_?page_?url|next_?link|href)$/i;
const HAS_MORE = /^(has_?next_?page|has_?more|more|has_?next|more_?results|is_?last_?page|last)$/i;
const TOTAL =
  /^(total|total_?count|total_?results|total_?hits|nb_?hits|count|total_?pages|nb_?pages|num_?found)$/i;

interface Candidate {
  target: string;
  name: string;
}

function requestParams(operation: Operation, members: Member[]): Candidate[] {
  const found = new Map<string, Candidate>();
  for (const param of operation.params)
    if (param.in === "query")
      found.set(`query:${param.name}`, { target: `query:${param.name}`, name: param.name });
  for (const member of members) {
    const body = member.graphql ? { variables: member.graphql.variables } : member.body?.value;
    if (body && typeof body === "object")
      for (const [pointer] of leaves(body)) {
        const name = pointer.split("/").pop() ?? "";
        found.set(`body:${generalize(pointer)}`, { target: `body:${generalize(pointer)}`, name });
      }
  }
  return [...found.values()];
}

function lastKey(pointer: string): string {
  return pointer.split("/").pop() ?? "";
}

function responsePointers(members: Member[]): { pointer: string; value: unknown }[] {
  const seen = new Map<string, unknown>();
  for (const member of members) {
    if (member.json === undefined) continue;
    for (const [pointer, value] of leaves(member.json)) {
      if (
        /\/\d+\//.test(pointer + "/") &&
        !/^\/(data|meta|pageInfo|paging|pagination)/.test(pointer)
      )
        continue;
      if (!seen.has(pointer)) seen.set(pointer, value);
    }
  }
  return [...seen.entries()].map(([pointer, value]) => ({ pointer, value }));
}

/** The longest array of objects in the response: what a page of results is. */
export function itemsPointer(json: unknown): string | undefined {
  let best: { pointer: string; length: number } | undefined;
  const visit = (value: unknown, pointer: string, depth: number) => {
    if (depth > 5 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      if (value.length && typeof value[0] === "object" && (!best || value.length > best.length))
        best = { pointer, length: value.length };
      return;
    }
    for (const [key, item] of Object.entries(value)) visit(item, `${pointer}/${key}`, depth + 1);
  };
  visit(json, "", 0);
  return best?.pointer;
}

function nextFromResponse(pointers: { pointer: string; value: unknown }[]) {
  const cursor = pointers.find(
    (p) => NEXT_KEY.test(lastKey(p.pointer)) && (typeof p.value === "string" || p.value === null),
  );
  const link = pointers.find(
    (p) =>
      NEXT_LINK.test(lastKey(p.pointer)) &&
      typeof p.value === "string" &&
      /^(https?:\/\/|\/|\?)/.test(p.value) &&
      /next/i.test(p.pointer),
  );
  const hasMore = pointers.find(
    (p) => HAS_MORE.test(lastKey(p.pointer)) && typeof p.value === "boolean",
  );
  const total = pointers.find((p) => TOTAL.test(lastKey(p.pointer)) && typeof p.value === "number");
  return { cursor, link, hasMore, total };
}

interface Evidence {
  params: Candidate[];
  pointers: { pointer: string; value: unknown }[];
  /** Per query param, the numbers it carried in order, with each answer's item count. */
  steps: Map<string, { value: number; items: number }[]>;
  next: ReturnType<typeof nextFromResponse>;
  items?: string;
  linkHeader: boolean;
  /** A request value traced to this same operation's previous response: a proven cursor. */
  traced?: { target: string; pointer: string };
}

function gather(operation: Operation, members: Member[]): Evidence {
  const params = requestParams(operation, members);
  const dep = operation.dependencies.find(
    (d) =>
      d.source.kind === "response" &&
      d.source.operationId === operation.id &&
      !d.target.startsWith("path:"),
  );
  const pointers = responsePointers(members);
  const evidence: Evidence = {
    params,
    pointers,
    steps: numericSteps(members),
    next: nextFromResponse(pointers),
    linkHeader: members.some((m) => /rel="?next"?/i.test(m.exchange.responseHeaders.link ?? "")),
  };
  const items = members.map((m) => itemsPointer(m.json)).find(Boolean);
  if (items) evidence.items = items;
  if (dep?.source.kind === "response")
    evidence.traced = { target: dep.target, pointer: dep.source.pointer };
  return evidence;
}

function cursorParam(e: Evidence): Candidate | undefined {
  if (e.traced) return e.params.find((p) => p.target === e.traced?.target);
  return e.params.find((p) => CURSOR_PARAM.test(p.name));
}

function cursorStyle(e: Evidence): Pagination | undefined {
  const encoded = encodedCursor(e);
  if (encoded) return encoded;
  const param = cursorParam(e);
  if (!param || !(e.next.cursor || e.traced)) return undefined;
  const nextPointer = e.traced?.pointer ?? generalize(e.next.cursor?.pointer ?? "");
  return { style: "cursor", param: param.target, nextPointer };
}

/** True for an opaque base64 token that decodes to digits or JSON: an encoded position. */
export function isEncodedCursor(value: unknown): boolean {
  if (typeof value !== "string" || value.length < 4 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value))
    return false;
  const text = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  if (/^\d+$/.test(text)) return true;
  try {
    const parsed = JSON.parse(text) as unknown;
    return !!parsed && typeof parsed === "object";
  } catch {
    return false;
  }
}

/** A `next…` response key holding an encoded cursor, paired with the request param it feeds. */
function encodedCursor(e: Evidence): Pagination | undefined {
  const next = e.pointers.find(
    (p) => /^next/i.test(lastKey(p.pointer)) && isEncodedCursor(p.value),
  );
  if (!next) return undefined;
  const key = lastKey(next.pointer)
    .replace(/^next[_-]?/i, "")
    .toLowerCase();
  const param =
    e.params.find((p) => p.name.toLowerCase() === key) ??
    e.params.find((p) => CURSOR_PARAM.test(p.name));
  if (!param) return undefined;
  return { style: "cursor", param: param.target, nextPointer: generalize(next.pointer) };
}

function linkStyle(e: Evidence): Pagination | undefined {
  if (e.linkHeader) return { style: "link", nextHeader: "header:link" };
  if (e.next.link) return { style: "link", nextPointer: generalize(e.next.link.pointer) };
  return undefined;
}

/** Numeric query values per param, in recording order, next to how many items each answer had. */
function numericSteps(members: Member[]): Evidence["steps"] {
  const steps: Evidence["steps"] = new Map();
  for (const member of members) {
    const pointer = itemsPointer(member.json);
    const list = pointer === undefined ? undefined : getPointer(member.json, pointer);
    const items = Array.isArray(list)
      ? list.length
      : Array.isArray(member.json)
        ? member.json.length
        : 0;
    for (const [name, raw] of new URL(member.exchange.url).searchParams)
      if (/^\d+$/.test(raw))
        steps.set(name, [...(steps.get(name) ?? []), { value: Number(raw), items }]);
  }
  return steps;
}

/**
 * An offset proven by the recording: a page as long as the limit, and the param advancing by
 * exactly that limit from one call to the next, whatever the site named it.
 */
function provenOffset(e: Evidence): Candidate | undefined {
  for (const limit of e.params.filter((p) => LIMIT_PARAM.test(p.name))) {
    const sizes = e.steps.get(limit.name);
    const size = sizes?.[0]?.value;
    if (!size || !sizes?.every((step) => step.value === size)) continue;
    for (const [name, steps] of e.steps) {
      if (name === limit.name || steps.length < 2) continue;
      const advances = steps.every(
        (step, index) => index === 0 || step.value - (steps[index - 1]?.value ?? 0) === size,
      );
      if (advances && steps.some((step) => step.items === size))
        return e.params.find((p) => p.name === name && p.target.startsWith("query:"));
    }
  }
  return undefined;
}

function countedStyle(e: Evidence): Pagination | undefined {
  const listed = !!(e.items || e.next.total);
  const proven = provenOffset(e);
  if (proven) return { style: "offset", param: proven.target };
  const offset = e.params.find((p) => OFFSET_PARAM.test(p.name));
  if (offset && listed) return { style: "offset", param: offset.target };
  const page = e.params.find((p) => PAGE_PARAM.test(p.name));
  if (page && (listed || e.next.hasMore)) return { style: "page", param: page.target };
  const cursor = cursorParam(e);
  return cursor && e.items ? { style: "cursor", param: cursor.target } : undefined;
}

/** The pagination style the evidence supports best, before the shared extras. */
function style(e: Evidence): Pagination | undefined {
  return cursorStyle(e) ?? linkStyle(e) ?? countedStyle(e);
}

export function detectPagination(operation: Operation, members: Member[]): Pagination | undefined {
  const evidence = gather(operation, members);
  const pagination = style(evidence);
  if (!pagination) return undefined;
  const limit = evidence.params.find((p) => LIMIT_PARAM.test(p.name));
  if (limit) pagination.limitParam = limit.target;
  if (evidence.next.hasMore) pagination.hasMorePointer = generalize(evidence.next.hasMore.pointer);
  if (evidence.next.total) pagination.totalPointer = generalize(evidence.next.total.pointer);
  if (evidence.items) pagination.itemsPointer = evidence.items;
  return pagination;
}

export interface DomPagerCandidate {
  text: string;
  href?: string;
  rel?: string;
  ariaLabel?: string;
  ariaCurrent?: string;
  disabled?: boolean;
  inPagerContainer?: boolean;
  tag?: string;
  selector?: string;
}

export interface DomPagerScanResult {
  kind: "next" | "load_more" | "page_number" | "none";
  next?: DomPagerCandidate;
  prev?: DomPagerCandidate;
  pages: DomPagerCandidate[];
  totalCandidates: number;
  duplicatesSkipped: number;
}

const NEXT_TEXT = /^(?:next(?:\s+page)?|older(?:\s+posts|\s+items)?|forward|[›»→>]+)$/i;
const PREV_TEXT = /^(?:prev(?:ious)?(?:\s+page)?|newer(?:\s+posts|\s+items)?|back|[‹«←<]+)$/i;
const LOAD_MORE_TEXT = /^(?:load\s+more|show\s+more|view\s+more|more\s+results)(?:\s*[….]+)?$/i;

function normalizeHref(href: string | undefined, currentUrl?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed === "#" || /^javascript:/i.test(trimmed)) return undefined;
  if (!currentUrl) return trimmed;
  try {
    return new URL(trimmed, currentUrl).toString();
  } catch {
    return trimmed;
  }
}

interface ScoredCandidate {
  candidate: DomPagerCandidate;
  score: number;
}

interface PagerScanState {
  seenUrls: Set<string>;
  currentNorm: string | undefined;
  bestNext?: ScoredCandidate;
  bestLoadMore?: ScoredCandidate;
  bestPrev?: ScoredCandidate;
  pages: DomPagerCandidate[];
  currentPageNum?: number;
  duplicatesSkipped: number;
}

function pickBetter(
  current: ScoredCandidate | undefined,
  candidate: DomPagerCandidate,
  score: number,
): ScoredCandidate {
  return !current || score > current.score ? { candidate, score } : current;
}

function nextScore(candidate: DomPagerCandidate, rel: string, aria: string): number {
  const bonus = candidate.inPagerContainer ? 20 : 0;
  if (/\bnext\b/.test(rel)) return 100 + bonus;
  const matched =
    NEXT_TEXT.test(candidate.text) || NEXT_TEXT.test(aria) || /\bnext\s+page\b/i.test(aria);
  if (!matched) return 0;
  return 70 + bonus + (candidate.tag === "a" && candidate.href ? 10 : 0);
}

function prevScore(candidate: DomPagerCandidate, rel: string, aria: string): number {
  const bonus = candidate.inPagerContainer ? 20 : 0;
  if (/\bprev\b/.test(rel)) return 100 + bonus;
  if (PREV_TEXT.test(candidate.text) || PREV_TEXT.test(aria)) return 70 + bonus;
  return 0;
}

function classifyPagerCandidate(
  state: PagerScanState,
  candidate: DomPagerCandidate,
  rel: string,
  aria: string,
): void {
  const next = nextScore(candidate, rel, aria);
  if (next > 0) {
    state.bestNext = pickBetter(state.bestNext, candidate, next);
    return;
  }
  if (LOAD_MORE_TEXT.test(candidate.text) || LOAD_MORE_TEXT.test(aria)) {
    state.bestLoadMore = pickBetter(
      state.bestLoadMore,
      candidate,
      60 + (candidate.inPagerContainer ? 20 : 0),
    );
    return;
  }
  const prev = prevScore(candidate, rel, aria);
  if (prev > 0) {
    state.bestPrev = pickBetter(state.bestPrev, candidate, prev);
    return;
  }
  if (/^\d+$/.test(candidate.text) && (candidate.inPagerContainer || candidate.href)) {
    state.pages.push(candidate);
  }
}

function buildPagerResult(state: PagerScanState, totalCandidates: number): DomPagerScanResult {
  const base = {
    ...(state.bestPrev ? { prev: state.bestPrev.candidate } : {}),
    pages: state.pages,
    totalCandidates,
    duplicatesSkipped: state.duplicatesSkipped,
  };
  if (state.bestNext) return { kind: "next", next: state.bestNext.candidate, ...base };
  if (state.bestLoadMore) return { kind: "load_more", next: state.bestLoadMore.candidate, ...base };
  const currentNum = state.currentPageNum;
  if (currentNum !== undefined) {
    const nextNum = state.pages.find((p) => Number(p.text) === currentNum + 1);
    if (nextNum) return { kind: "page_number", next: nextNum, ...base };
  }
  return { kind: "none", ...base };
}

function cleanText(value?: string): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function isCurrentFlag(ariaCurrent?: string): boolean {
  return ariaCurrent === "page" || ariaCurrent === "true";
}

function registerUrl(state: PagerScanState, href: string | undefined): boolean {
  if (!href) return true;
  if ((state.currentNorm && href === state.currentNorm) || state.seenUrls.has(href)) {
    state.duplicatesSkipped += 1;
    return false;
  }
  state.seenUrls.add(href);
  return true;
}

/**
 * Classifies DOM pagination controls in a single pass, deduplicating repeated target URLs and
 * ignoring disabled or current-page controls.
 */
export function scanDomPager(
  candidates: readonly DomPagerCandidate[],
  currentUrl?: string,
): DomPagerScanResult {
  const state: PagerScanState = {
    seenUrls: new Set<string>(),
    currentNorm: normalizeHref(currentUrl),
    pages: [],
    duplicatesSkipped: 0,
  };
  for (const raw of candidates) {
    const text = cleanText(raw.text);
    const isCurrent = isCurrentFlag(raw.ariaCurrent);
    if (isCurrent && /^\d+$/.test(text)) {
      state.currentPageNum = Number(text);
      continue;
    }
    if (raw.disabled || isCurrent) continue;
    const href = normalizeHref(raw.href, currentUrl);
    if (!registerUrl(state, href)) continue;
    const candidate: DomPagerCandidate = { ...raw, text, ...(href ? { href } : {}) };
    classifyPagerCandidate(
      state,
      candidate,
      (raw.rel ?? "").toLowerCase(),
      cleanText(raw.ariaLabel),
    );
  }
  return buildPagerResult(state, candidates.length);
}

/** One-pass browser-side DOM pager candidate collector expression. */
export const DOM_PAGER_SCAN_EXPRESSION = `(() => {
  const pagerSel = 'nav[aria-label*="pag" i], [class*="paginat" i], [role="navigation"]';
  const els = document.querySelectorAll('a[href], button, [role="button"], [role="link"]');
  const out = [];
  for (const el of els) {
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    out.push({
      text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
      href: el.getAttribute('href') || undefined,
      rel: el.getAttribute('rel') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      ariaCurrent: el.getAttribute('aria-current') || undefined,
      disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
      inPagerContainer: Boolean(el.closest(pagerSel)),
      tag: el.tagName.toLowerCase(),
    });
    if (out.length >= 200) break;
  }
  return { url: location.href, candidates: out };
})()`;
