// Every kernel effect, declared once: the call that reaches it, what it does, what the kernel
// checks before it runs (a tab this cell may use, a site the user allows) and the errors it may
// raise. cellEffects() is checked against this table at startup, and help('effects') is written
// from it, so the reference and the kernel never drift.
import type { ErrorCode } from "@browserkit/protocol";

export type EffectNeed = "tab" | "site";

export interface EffectDoc {
  name: string;
  call: string;
  does: string;
  needs: readonly EffectNeed[];
  errors: readonly ErrorCode[];
}

export const EFFECTS = [
  {
    name: "secret.forbidden",
    call: "a password or profile values in browser code",
    does: "refused: secrets travel only between the machine and the page",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "secret.signIn",
    call: "bu.signIn({account?, method?, bringToFront?}) / bu.signInWithGoogle({account?})",
    does: "signs in with Chrome's own saved login and a one-time code from the user's webmail, by the site's method (password, email code or link, Google, phone hand-off), clicking a one-touch check once; the model never sees the password; {bringToFront: true} is the only opt-in that shows its tab first (password managers skip hidden tabs), and without it the sign-in never activates its tab on the normal path",
    needs: ["tab"],
    errors: ["SIGNED_OUT", "PROTECTED_UI"],
  },
  {
    name: "secret.fill",
    call: "bu.fillCode(), bu.fillProfile()",
    does: "types a one-time code or the user's profile values into the page",
    needs: ["tab"],
    errors: ["TARGET_NOT_FOUND", "INPUT_FAILED", "INPUT_NOT_APPLIED"],
  },
  {
    name: "secret.newPassword",
    call: "bu.newPassword()",
    does: "types a strong new password made in the engine into a sign-up form; Chrome's own save prompt keeps it",
    needs: ["tab"],
    errors: ["INVALID_TARGET"],
  },
  {
    name: "secret.saveAccount",
    call: "bu.saveAccount({method, account})",
    does: "records how the current site signs an account in (password, email-otp, magic-link, google or phone-only) for this browser profile; never a password",
    needs: ["tab"],
    errors: ["INVALID_TARGET", "INVALID_INPUT"],
  },
  {
    name: "secret.verifyLink",
    call: "bu.openVerifyLink({waitMs?})",
    does: "opens the verification link the site just mailed, read from the user's own signed-in webmail; the link never reaches code",
    needs: ["tab"],
    errors: ["INVALID_TARGET"],
  },
  {
    name: "net.sessionHeaders",
    call: "mapped-site calls",
    does: "the sign-in headers a site's own code sends, for calls made without a tab",
    needs: [],
    errors: [],
  },
  {
    name: "net.pageCall",
    call: "mapped-site calls from the site's own tab",
    does: "sends one request with the page's own fetch, sign-in values filled in by the engine and never shown to code",
    needs: ["tab"],
    errors: ["NETWORK"],
  },
  {
    name: "net.fetch",
    call: "browser.fetch(url, options)",
    does: "fetches with the user's cookies and no tab; the first fetch to a mapped site lists its operations as mapped, and the third not-found address on one site stops with URL_GUESSING unless {expectMissing: true}; {expect: 'json'|'pdf'|...} fails with a named soft block when the answer is an HTML bot wall, and a blocked host stays quiet during its cooldown",
    needs: ["site"],
    errors: [
      "NETWORK",
      "PROXY_ERROR",
      "BOT_WALL",
      "WAF_CHALLENGE",
      "CAPTCHA_REQUIRED",
      "RATE_LIMITED",
      "TIMEOUT",
      "URL_GUESSING",
    ],
  },
  {
    name: "site.call",
    call: "siteMapper.call/watch/write/batch, site.run(name, inputs)",
    does: "calls a mapped site's API or runs a saved ability",
    needs: ["site"],
    errors: ["NOT_MAPPED", "SIGNED_OUT", "BOT_WALL", "SITE_BROKEN", "ABILITY_NEEDS"],
  },
  {
    name: "net.google",
    call: "google(query, options)",
    does: "Google results as data",
    needs: ["site"],
    errors: ["NETWORK", "BOT_WALL"],
  },
  {
    name: "overlay.click",
    call: "browser.clickExtensionOverlay({selector?, text?, label?, index?})",
    does: "resolves a target inside a closed shadow root or a chrome-extension:// frame on the DevTools protocol (pierced document, backend node id, box model) and clicks it with real CDP input; returns what was clicked, its coordinates, frame and overlay type, and refuses to click the page underneath when no overlay is present",
    needs: ["tab"],
    errors: ["TARGET_NOT_FOUND", "PROTECTED_UI"],
  },
  {
    name: "overlay.evict",
    call: "browser.evictAutofillOverlay()",
    does: "detects a password-manager autofill surface inside a closed shadow root or extension frame, reports its type, element and frame, and evicts it in a fixed order (Escape, blur, remove); the sign-in path runs the same eviction before typing",
    needs: ["tab"],
    errors: ["TARGET_NOT_FOUND"],
  },
  {
    name: "page.media",
    call: "page.media.inspect(), page.recordMedia()",
    does: "what is playing in the tab, or a recording of a media element",
    needs: ["tab"],
    errors: ["TARGET_NOT_FOUND", "UNSUPPORTED"],
  },
  {
    name: "user.handoff",
    call: "bu.handoff(message, {selector?, wait?, start?, kind?, actionLabel?})",
    does: "asks the user to do a step in the tab and waits for it",
    needs: ["tab"],
    errors: ["TIMEOUT"],
  },
  {
    name: "tab.quiet",
    call: "browser.openTab(url, {quiet: true})",
    does: "mutes the tab and keeps it from stealing focus",
    needs: ["tab"],
    errors: [],
  },
  {
    name: "tab.humanInput",
    call: "a bot check or challenge seen in a tab",
    does: "turns human-like pointer and key timing on for this tab until it closes",
    needs: ["tab"],
    errors: [],
  },
  {
    name: "page.recording",
    call: "page.recordVideo(), page.recordTab()",
    does: "records the tab as a video or frames in the workspace",
    needs: ["tab"],
    errors: ["UNSUPPORTED", "INVALID_INPUT"],
  },
  {
    name: "tab.takes",
    call: "browser.takes(chatId?), browser.saveTake(tabId, name), browser.dropTake(tabId)",
    does: "the recordings the recordAgentTabs setting made of chats' tabs, saved to the workspace; one nobody collects is dropped 30 minutes after it stops",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "net.closed",
    call: "end-of-cell learning (internal)",
    does: "what tabs this cell closed had recorded, handed over once for learning",
    needs: [],
    errors: [],
  },
  {
    name: "net.capture",
    call: "page.network.list/waitFor/get/body/save, page.replay()",
    does: "the tab's recorded requests, and replaying one",
    needs: ["tab"],
    errors: ["TIMEOUT", "INVALID_INPUT", "REPLAY_ORIGIN"],
  },
  {
    name: "page.streams",
    call: "page.streams.start/stop/list/waitFor/describe",
    does: "the tab's WebSocket, server-sent event and data channel messages, scrubbed",
    needs: ["tab"],
    errors: ["UNSUPPORTED", "INVALID_INPUT"],
  },
  {
    name: "page.notifications",
    call: "page.notifications.start/stop/list/waitFor/badge",
    does: "the tab's push messages, notifications, app badge and unread count, scrubbed",
    needs: ["tab"],
    errors: ["UNSUPPORTED", "INVALID_INPUT"],
  },
  {
    name: "net.rules",
    call: "page.rules.block/headers/mock/clear",
    does: "per-tab network rules",
    needs: ["tab"],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "page.permission",
    call: "page.permissions.allow/block/reset, page.setLocation()",
    does: "presets a site permission the page would prompt for",
    needs: ["tab"],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "page.claws",
    call: "page.db, page.downloads, page.archive, page.freeze, page.dryRun",
    does: "the tab's IndexedDB, Cache Storage and storage changes, its downloads, PDF/MHTML receipts, state snapshots and dry-run interception of writes; each turns its CDP domain on only while used, and returns scrubbed values",
    needs: ["tab"],
    errors: ["INVALID_INPUT", "TARGET_NOT_FOUND", "TIMEOUT", "CODE_ERROR", "EXPECTATION_FAILED"],
  },
  {
    name: "browser.info",
    call: "browser.openTab(url) with no tab yet",
    does: "finds the connected browser to open the first tab in",
    needs: [],
    errors: [],
  },
  {
    name: "job.start",
    call: "browser.job(items, fn, options), browser.snipe(), browser.job.cancel(id)",
    does: "background work that outlives the cell",
    needs: [],
    errors: ["INVALID_INPUT", "TIMEOUT"],
  },
  {
    name: "job.progress",
    call: "bu.progress(done, total, label)",
    does: "shows the user how far long work has got",
    needs: [],
    errors: [],
  },
  {
    name: "tab.reset",
    call: "browser.reset()",
    does: "stops this chat's jobs and closes the tabs it opened (kept ones stay)",
    needs: [],
    errors: [],
  },
  {
    name: "tab.reap",
    call: "end of a run",
    does: "closes pop-ups this chat's tabs opened",
    needs: [],
    errors: [],
  },
  {
    name: "tab.close",
    call: "browser.closeTab(id), page.close()",
    does: "closes a tab",
    needs: [],
    errors: ["INVALID_TARGET"],
  },
  {
    name: "tab.park",
    call: "browser.parkTab(tab?), browser.parkIdleTabs()",
    does: "parks (discards from memory, keeping the tab) one owned idle background tab; the next interaction revives it in the background; active, pinned, audible, protected or borrowed tabs are refused with a reason",
    needs: [],
    errors: ["INVALID_TARGET", "INVALID_INPUT"],
  },
  {
    name: "tab.front",
    call: "page.bringToFront({bringToFront?})",
    does: "shows a tab: opens its folded agent group, makes it active and focuses its window (in background mode a normal run's request is held back with heldInBackground: true instead of stealing focus, unless the caller passes {bringToFront: true} for a sign-in or password-manager step; the result names the previous visibilityState when readable)",
    needs: [],
    errors: ["INVALID_TARGET", "TARGET_LOST"],
  },
  {
    name: "browser.settings",
    call: "browser.settings(changes?)",
    does: "reads or changes presentation settings (tab groups, cursor, glow, recording)",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "extension.reload",
    call: "browser.reloadExtension()",
    does: "reloads the extension after this answer is sent",
    needs: [],
    errors: [],
  },
  {
    name: "browser.windows",
    call: "browser.windows.list/resize/close",
    does: "the user's Chrome windows",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "browser.tabGroups",
    call: "browser.tabGrouping(enabled?)",
    does: "whether the agent's tabs are grouped",
    needs: [],
    errors: [],
  },
  {
    name: "browser.library",
    call: "browser.history, browser.bookmarks, browser.downloads, browser.identity, browser.context()",
    does: "the user's history, bookmarks, downloads and Google accounts",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "page.guard",
    call: "page.read()",
    does: "marks a list the page already contradicted, its location, or a partial list",
    needs: [],
    errors: [],
  },
  {
    name: "page.visual",
    call: "page.canvas.list/tap, page.visual.regionDiff(clip, baseline?), page.visual.occlusion(target)",
    does: "canvases and their drawn text, a clipped pixel diff against a baseline, and whether something covers a target",
    needs: ["tab"],
    errors: ["INVALID_INPUT", "TARGET_NOT_FOUND", "UNSUPPORTED"],
  },
  {
    name: "page.mediaTap",
    call: "page.media.audioState(), page.media.captions.start/stop/list/waitFor",
    does: "whether the tab plays sound, its media elements, and captions watched between start and stop",
    needs: ["tab"],
    errors: ["INVALID_INPUT", "TIMEOUT"],
  },
  {
    name: "page.pip",
    call: "page.pip(action?)",
    does: "enters, exits or reports picture-in-picture for the tab",
    needs: ["tab"],
    errors: ["UNSUPPORTED"],
  },
  {
    name: "browser.workspaces",
    call: "browser.workspaces.*, browser.suspension.protect/suspendIdle/status",
    does: "the user's tab groups, saved workspaces, and keeping or discarding background tabs",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "secret.capture",
    call: "page.captureSecret({selector?, name?, handle?}) / vault.captureFromSelector(selector, {name?, handle?})",
    does: "reads a newly minted key or token from the page DOM in the engine and stores it in the machine-side vault bound to this site's registrable domain; returns only {captured, handle, site} and the value is scrubbed from every later step and answer",
    needs: ["tab"],
    errors: ["INVALID_TARGET", "TARGET_NOT_FOUND"],
  },
  {
    name: "secret.pinSignup",
    call: "page.pinSignupDomain()",
    does: "pins this page's registrable domain as the signup domain for the profile before an external SSO/IdP redirect, so vault logins are served only on the pinned domain while the pin is fresh",
    needs: ["tab"],
    errors: ["INVALID_TARGET"],
  },
  {
    name: "secret.verifyKey",
    call: "vault.verifyKey(handle, verifyUrl)",
    does: "presents the vault-captured secret for handle to the verify endpoint from the machine and returns sanitized status only (ok/unauthorized/forbidden/error with httpStatus and latency); the key never reaches code",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "secret.regeneratePassword",
    call: "vault.regeneratePassword(policy?, seed?, level?)",
    does: "deterministically makes the password for a policy at a fallback level (simpler rules as the level rises, never below the strength floor); the same policy, seed and level always give the same password, and it is scrubbed from steps and answers",
    needs: [],
    errors: ["INVALID_INPUT"],
  },
  {
    name: "page.selectFreeScopes",
    call: "page.selectFreeScopes()",
    does: "ticks every free OAuth/API permission checkbox on the page, skipping disabled, locked and paid-tier scopes (price markers and paid labels), and returns the selected and skipped labels",
    needs: ["tab"],
    errors: ["TARGET_NOT_FOUND"],
  },
] as const satisfies readonly EffectDoc[];

export type EffectName = (typeof EFFECTS)[number]["name"];

// What the kernel itself may raise before an effect runs.
const NEED_ERRORS: Record<EffectNeed, readonly ErrorCode[]> = {
  tab: ["INVALID_TARGET", "TAB_DEAD", "SITE_BLOCKED"],
  site: ["SITE_BLOCKED"],
};

/** Everything a call to this effect may raise: the kernel's checks first, then its own. */
export function effectErrors(doc: EffectDoc): ErrorCode[] {
  return [...new Set([...doc.needs.flatMap((need) => NEED_ERRORS[need]), ...doc.errors])];
}

const NEED_TEXT: Record<EffectNeed, string> = {
  tab: "a tab this chat may use, on an allowed site",
  site: "a site the user allows",
};

/** help('effects'): one line per effect, from the declarations. */
export function effectsHelp(): string {
  const lines = EFFECTS.map((doc: EffectDoc) => {
    const needs = doc.needs.length
      ? ` Needs ${doc.needs.map((n) => NEED_TEXT[n]).join(" and ")}.`
      : "";
    const errors = effectErrors(doc);
    return `${doc.call}: ${doc.does}.${needs}${errors.length ? ` May raise ${errors.join(", ")}.` : ""}`;
  });
  return (
    "What browser code can ask of Chrome besides page steps, and what each call needs and may raise (help('errors') says what to do about each code). " +
    lines.join(" ")
  );
}

/**
 * Throws unless the effects match the declarations exactly: every effect declared, every
 * declaration implemented, and each effect asks the kernel to check exactly what it declares.
 */
export function checkDeclared(
  effects: readonly { name: string; tab?: unknown; site?: unknown }[],
): void {
  const docs = new Map<string, EffectDoc>(EFFECTS.map((doc) => [doc.name, doc]));
  const seen = new Set<string>();
  for (const effect of effects) {
    const doc = docs.get(effect.name);
    if (!doc) throw new Error(`INTERNAL: effect ${effect.name} is not declared in kernel-effects`);
    if (seen.has(effect.name)) throw new Error(`INTERNAL: effect ${effect.name} is defined twice`);
    seen.add(effect.name);
    const wantsTab = doc.needs.includes("tab");
    const wantsSite = doc.needs.includes("site");
    if (wantsTab !== Boolean(effect.tab) || wantsSite !== Boolean(effect.site))
      throw new Error(`INTERNAL: effect ${effect.name} does not check what it declares`);
  }
  const missing = [...docs.keys()].filter((name) => !seen.has(name));
  if (missing.length)
    throw new Error(`INTERNAL: declared effects not implemented: ${missing.join(", ")}`);
}
