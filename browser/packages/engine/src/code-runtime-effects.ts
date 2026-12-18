// What browser code may ask for besides steps, as declared kernel effects (see kernel.ts): each
// says which tab and which site it reaches, and the kernel authorizes and guards them before it
// runs. Anything no effect claims goes to Core.
import { isObject, type Effect } from "./kernel.js";
import { checkDeclared } from "./kernel-effects.js";
import type { Cell } from "./code-runtime-host.js";
import { jobs, saveJobs } from "./code-runtime-jobs.js";
import { jobCall, cancelJobs } from "./code-runtime-job-control.js";
import { toOffscreen } from "./code-offscreen-host.js";
import { notePreviewActivity } from "./native-browser-preview.js";
import { fillCodeOnPage, signInToPage } from "./native-browser-signin.js";
import {
  clickExtensionOverlayInTab,
  evictAutofillOverlayInTab,
} from "./native-browser-extension-overlay-runtime.js";
import type { OverlayTargetSpec } from "./native-browser-overlay-shadow.js";
import { rememberPasswordless } from "./native-browser-signin-passwordless.js";
import { newPasswordOnPage, openVerifyLinkOnPage } from "./native-browser-signin-extras.js";
import { finishVerifiedSignup } from "./native-browser-vault.js";
import { saveAccountMethod } from "./native-browser-signin-method.js";
import { fillProfileOnPage } from "./native-browser-profile.js";
import { parsePageCall, preparePageCall, runPageCall } from "./native-browser-page-call.js";
import { vaultFor } from "./native-browser-seal.js";
import { loadSessionHeaders, sessionHeadersFor } from "./native-browser-session-headers.js";
import { resetChatTabs, reapChatPopups } from "./native-browser-tab-cleanup.js";
import { parkIdleCall, parkTabCall } from "./code-tab-park.js";
import { disableQuietTab, enableQuietTab } from "./native-browser-quiet.js";
import { networkCall } from "./native-browser-network.js";
import { takeClosedTabs } from "./native-browser-network-closed.js";
import { streamsCall } from "./native-browser-streams.js";
import { pushCall } from "./native-browser-push.js";
import { pageGuard } from "./page-guard.js";
import { mediaCall, type MediaRequest } from "./native-browser-media.js";
import { isLibraryRequest, libraryCall } from "./native-browser-library.js";
import { windowsCall } from "./native-browser-windows.js";
import { tabGroupsCall } from "./native-browser-groups.js";
import { recordingCall } from "./native-browser-recording.js";
import { takesCall } from "./native-browser-takes.js";
import { settingsCall } from "./native-browser-settings.js";
import { closeTabCall } from "./code-tab-close.js";
import { bringTabToFront } from "./code-tab-front.js";
import { currentFocusPolicy } from "./engine-config.js";
import { rulesCall } from "./native-browser-rules.js";
import { permissionCall } from "./native-browser-permissions.js";
import { googleCall } from "./native-browser-google.js";
import { fetchCall, isFetchRequest, type HopCheck } from "./native-browser-fetch.js";
import { mappedNotice, noteFetchStatus } from "./native-browser-fetch-guard.js";
import { PortalBlockError } from "./portal-challenge.js";
import { hostIncidents } from "./portal-cooldown.js";
import { noteChallengeSeen } from "./native-browser-human-input.js";
import { clawsCall } from "./native-browser-claws.js";
import {
  mediaTapEffect,
  pipEffect,
  visualEffect,
  workspacesEffect,
} from "./native-browser-claw-effects.js";
import { captureSecretOnPage } from "./native-browser-capture-secret.js";
import { selectFreeScopesOnPage } from "./native-browser-scope-selection.js";
import { regeneratePassword, type PasswordPolicy } from "./native-browser-password-policy.js";
import { rememberSecrets } from "./native-browser-secrets.js";

type Value = Record<string, unknown>;

/** What the effects need from the cell host. */
export interface EffectHost {
  callCore(cell: Cell, request: unknown): Promise<unknown>;
  handoff(cell: Cell, request: object): Promise<unknown>;
  /** The cell's per-hop site check for browser.fetch redirects; undefined when nothing is blocked. */
  fetchHops?(cell: Cell): Promise<HopCheck | undefined>;
}

const has = (key: string) => (value: Value) => isObject(value[key]);
const named =
  (key: string, ...names: string[]) =>
  (value: Value) =>
    names.length ? names.includes(value[key] as string) : typeof value[key] === "string";
const inner = (key: string) => (value: Value) => (value[key] as { target?: unknown }).target;
const target = (value: Value) => value.target;

function secretEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "secret.forbidden",
      // Passwords, codes and profile values travel only between the machine and the engine.
      match: (value) => "credential" in value || value.profile === "values",
      run: async (_, value) => {
        throw new Error(
          "credential" in value
            ? "FORBIDDEN: use bu.signIn() to sign in"
            : "FORBIDDEN: use bu.fillProfile() to fill a form",
        );
      },
    },
    {
      name: "secret.signIn",
      match: has("signIn"),
      tab: inner("signIn"),
      run: async (cell, value, tabId = 0) => {
        void notePreviewActivity(cell.run.chatId, tabId);
        const { account, method, challenge, bringToFront } = value.signIn as {
          account?: unknown;
          method?: unknown;
          challenge?: unknown;
          bringToFront?: unknown;
        };
        const select = async (
          choices: string[],
          provider?: string,
        ): Promise<string | undefined> => {
          const target = [...cell.allowed.values(), ...cell.opened.values()].find(
            (item) => item.tabId === tabId,
          );
          if (!target) return undefined;
          const outcome = await host.handoff(cell, {
            target,
            kind: "auth",
            choices,
            message: `Choose the ${provider ?? "password manager"} account to sign in with.`,
          });
          return outcome && typeof outcome === "object" && "choice" in outcome
            ? String((outcome as { choice: unknown }).choice)
            : undefined;
        };
        const result = await signInToPage(
          tabId,
          { account, method, challenge, bringToFront, select },
          (ask) => host.callCore(cell, ask),
        );
        if (result.signedIn === true) {
          cell.steps.push({
            internal: true,
            vault: true,
            ...(result.site ? { site: result.site } : {}),
          });
        }
        return result;
      },
    },
    {
      name: "secret.fill",
      match: (value) => isObject(value.fillCode) || isObject(value.fillProfile),
      tab: (value) => ((value.fillCode ?? value.fillProfile) as { target?: unknown }).target,
      run: async (cell, value, tabId = 0): Promise<unknown> => {
        const request = (value.fillCode ?? value.fillProfile) as {
          waitMs?: unknown;
          fields?: unknown;
        };
        const result = value.fillCode
          ? await withVerifiedSave(tabId, fillCodeOnPage(tabId, request), (ask) =>
              host.callCore(cell, ask),
            )
          : await fillProfileOnPage(tabId, request, (ask) => host.callCore(cell, ask));
        const filled = isObject(result)
          ? result.filled === true || (Array.isArray(result.filled) && result.filled.length > 0)
          : false;
        if (filled) {
          const site =
            isObject(result) && "site" in result && typeof result.site === "string"
              ? result.site
              : undefined;
          cell.steps.push({ internal: true, vault: true, ...(site ? { site } : {}) });
        }
        return result;
      },
    },
    ...signUpEffects(host),
    ...opsSolverEffects(host),
  ];
}

/** Ops-solver vault helpers: secrets stay between the page, the engine and the machine vault. */
function opsSolverEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "secret.capture",
      match: has("captureSecret"),
      tab: inner("captureSecret"),
      run: async (cell, value, tabId = 0) =>
        captureSecretOnPage(
          tabId,
          value.captureSecret as { selector?: string; name?: string; handle?: string },
          (ask) => host.callCore(cell, ask),
        ),
    },
    {
      name: "secret.pinSignup",
      match: has("pinSignupDomain"),
      tab: inner("pinSignupDomain"),
      run: async (cell, _value, tabId = 0) => {
        const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? "";
        if (!url) throw new Error("INVALID_TARGET: pinSignupDomain needs the tab's page");
        const answer = (await host
          .callCore(cell, { credential: "pin-signup-domain", url })
          .catch(() => undefined)) as
          { pinned?: unknown; host?: unknown; registrableDomain?: unknown } | undefined;
        if (!answer || answer.pinned !== true)
          throw new Error("INVALID_TARGET: pinSignupDomain needs an http(s) page");
        return {
          pinned: true,
          site: typeof answer.host === "string" ? answer.host : "",
          registrableDomain:
            typeof answer.registrableDomain === "string" ? answer.registrableDomain : "",
        };
      },
    },
    {
      name: "secret.verifyKey",
      match: has("verifyKey"),
      run: async (cell, value) => {
        const request = value.verifyKey as { handle?: unknown; url?: unknown; verifyUrl?: unknown };
        const handle = String(request.handle ?? "");
        const verifyUrl = String(request.verifyUrl ?? request.url ?? "");
        if (!handle || !verifyUrl)
          throw new Error("INVALID_INPUT: verifyKey needs a handle and a verify URL");
        const answer = (await host
          .callCore(cell, { credential: "verify-key", url: verifyUrl, handle })
          .catch(() => undefined)) as
          | { status?: unknown; httpStatus?: unknown; latencyMs?: unknown; reason?: unknown }
          | undefined;
        if (!answer || typeof answer.status !== "string")
          return { status: "error", latencyMs: 0, reason: "the vault did not answer" };
        return {
          status: answer.status,
          ...(typeof answer.httpStatus === "number" ? { httpStatus: answer.httpStatus } : {}),
          latencyMs: typeof answer.latencyMs === "number" ? answer.latencyMs : 0,
          ...(typeof answer.reason === "string" ? { reason: answer.reason } : {}),
        };
      },
    },
    {
      name: "secret.regeneratePassword",
      match: has("regeneratePassword"),
      run: async (_, value) => {
        const request = value.regeneratePassword as {
          policy?: PasswordPolicy;
          seed?: unknown;
          level?: unknown;
        };
        const policy = (request.policy ?? {}) as PasswordPolicy;
        const seed =
          typeof request.seed === "string" && request.seed ? request.seed : "graft-password";
        const level = Number(request.level ?? 0);
        const password = regeneratePassword(policy, seed, Number.isFinite(level) ? level : 0);
        rememberSecrets([password]);
        return { password, level: Math.max(0, Math.floor(level) || 0), length: password.length };
      },
    },
  ];
}

/** Sign-up helpers: secrets stay in the engine. */
function signUpEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "secret.newPassword",
      match: has("newPassword"),
      tab: inner("newPassword"),
      run: async (cell, value, tabId = 0) =>
        newPasswordOnPage(
          tabId,
          (ask) => host.callCore(cell, ask),
          value.newPassword as { policy?: PasswordPolicy; seed?: string; level?: number },
        ),
    },
    {
      name: "secret.saveAccount",
      match: has("saveAccount"),
      tab: inner("saveAccount"),
      run: async (cell, value, tabId = 0) =>
        saveAccountMethod(tabId, value.saveAccount as Record<string, unknown>, (ask) =>
          host.callCore(cell, ask),
        ),
    },
    {
      name: "secret.verifyLink",
      match: has("verifyLink"),
      tab: inner("verifyLink"),
      run: async (cell, value, tabId = 0) => {
        const ask = (request: unknown) => host.callCore(cell, request);
        return withVerifiedSave(
          tabId,
          openVerifyLinkOnPage(tabId, value.verifyLink as { waitMs?: unknown }),
          ask,
        );
      },
    },
  ];
}

async function bestEffortCore(host: EffectHost, cell: Cell, request: unknown): Promise<void> {
  try {
    await host.callCore(cell, request);
  } catch {
    // The shared limiter is additive: an older host or a failed call never blocks a fetch.
  }
}

function retryAfterHeaderOf(headers: unknown): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() === "retry-after" && typeof value === "string") return value;
  }
  return undefined;
}

async function guardedFetch(host: EffectHost, cell: Cell, value: Value): Promise<unknown> {
  const request = value.fetch as { url?: unknown; expectMissing?: unknown };
  const url = String(request.url);
  const chatId = cell.run.chatId;
  // A host that just answered with a bot wall or a throttle stays quiet until its cooldown ends:
  // another request now would only extend the block.
  hostIncidents.assertClear(url);
  await bestEffortCore(host, cell, { rateLimit: "acquire", url });
  let result: Value;
  try {
    result = (await fetchCall(value, await host.fetchHops?.(cell))) as Value;
  } catch (error) {
    if (error instanceof PortalBlockError) {
      hostIncidents.note(error.block, url);
      if (error.block.code === "RATE_LIMITED") {
        await bestEffortCore(host, cell, {
          rateLimit: "record",
          url,
          status: 429,
          ...(error.block.retryAfterMs !== undefined
            ? { retryAfterMs: error.block.retryAfterMs }
            : {}),
        });
      }
    }
    throw error;
  }
  const status = Number(result.status);
  const retryAfter = retryAfterHeaderOf(result.headers);
  await bestEffortCore(host, cell, {
    rateLimit: "record",
    url,
    status: Number.isFinite(status) ? status : 0,
    ...(retryAfter ? { retryAfter } : {}),
  });
  noteFetchStatus(chatId, url, status, request.expectMissing === true);
  const mapped = await mappedNotice(chatId, url, (site) =>
    host.callCore(cell, { siteMapper: "operations", site }),
  );
  return mapped ? { ...result, mapped } : result;
}

function webEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "net.sessionHeaders",
      match: has("sessionHeaders"),
      run: async (_, value) => {
        await loadSessionHeaders();
        return {
          headers: sessionHeadersFor(String((value.sessionHeaders as { url?: unknown }).url ?? "")),
        };
      },
    },
    {
      name: "net.pageCall",
      match: has("pageCall"),
      tab: inner("pageCall"),
      run: async (cell, value, tabId = 0) => {
        const call = parsePageCall(value.pageCall);
        const tab = await chrome.tabs.get(tabId);
        const vault = vaultFor(cell.run.chatId);
        await loadSessionHeaders();
        return runPageCall(
          tabId,
          preparePageCall(vault, tab.url, call, sessionHeadersFor),
          call.request.url,
        );
      },
    },
    {
      name: "net.fetch",
      match: (value) => isFetchRequest(value),
      site: (value) => (value.fetch as { url?: unknown }).url,
      run: (cell, value) => guardedFetch(host, cell, value),
    },
    {
      name: "site.call",
      match: named("siteMapper"),
      site: (value) => value.site,
      run: (cell, value) => host.callCore(cell, value),
    },
    {
      name: "net.google",
      match: named("google"),
      site: () => "https://www.google.com/",
      run: (_, value) => googleCall(value),
    },
  ];
}

function tabEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "overlay.click",
      // A closed shadow root or chrome-extension:// iframe is invisible to page JS: resolve the
      // target on the protocol and send a real click at its box-model point.
      match: has("extensionOverlay"),
      tab: inner("extensionOverlay"),
      run: async (_, value, tabId = 0) =>
        clickExtensionOverlayInTab(tabId, value.extensionOverlay as OverlayTargetSpec),
    },
    {
      name: "overlay.evict",
      // #535: the autofill menu over a sign-in field is evicted at the protocol level.
      match: has("autofillOverlay"),
      tab: inner("autofillOverlay"),
      run: async (_, __, tabId = 0) => evictAutofillOverlayInTab(tabId),
    },
    {
      name: "page.media",
      match: has("media"),
      tab: inner("media"),
      run: (_, value, tabId = 0) => mediaCall(tabId, value.media as MediaRequest),
    },
    {
      name: "user.handoff",
      match: has("handoff"),
      tab: inner("handoff"),
      run: (cell, value) => host.handoff(cell, value.handoff as object),
    },
    {
      name: "tab.quiet",
      match: has("quiet"),
      tab: inner("quiet"),
      run: (_, value, tabId = 0) => quietCall(tabId, value.quiet as { enabled?: unknown }),
    },
    {
      name: "tab.humanInput",
      // A bot check seen in a tab turns curved pointer and key timing on for that tab alone;
      // the global setting stays off for speed. forgetHumanInput clears it when the tab closes.
      match: has("humanInput"),
      tab: inner("humanInput"),
      run: async (_, _value, tabId = 0) => {
        noteChallengeSeen(tabId);
        return { humanInput: true };
      },
    },
    {
      name: "tab.takes",
      match: named("takes"),
      run: (_, value) => takesCall(value),
    },
    {
      name: "page.recording",
      match: named("recording"),
      tab: target,
      run: (_, value, tabId = 0) => recordingCall(tabId, value),
    },
    {
      // A closed tab cannot be authorized any more: only ids this cell names are handed over.
      name: "net.closed",
      match: (value) => value.network === "take-closed",
      run: async (_, value) =>
        takeClosedTabs(Array.isArray(value.tabs) ? value.tabs.filter(Number.isSafeInteger) : []),
    },
    {
      name: "net.capture",
      match: named("network"),
      tab: target,
      run: (_, value, tabId = 0) => networkCall(tabId, value.network as string, value),
    },
    {
      name: "page.streams",
      match: named("streams"),
      tab: target,
      run: (_, value, tabId = 0) => streamsCall(tabId, value.streams as string, value),
    },
    {
      name: "page.notifications",
      match: named("notifications"),
      tab: target,
      run: (_, value, tabId = 0) => pushCall(tabId, value.notifications as string, value),
    },
    {
      name: "net.rules",
      match: named("rules"),
      tab: target,
      run: (_, value, tabId = 0) => rulesCall(tabId, value),
    },
    {
      name: "page.claws",
      match: named("claws"),
      tab: target,
      run: (_, value, tabId = 0) => clawsCall(tabId, value),
    },
    {
      name: "page.permission",
      match: named("permission", "set"),
      tab: target,
      run: (_, value, tabId = 0) => permissionCall(tabId, value),
    },
    {
      name: "page.selectFreeScopes",
      match: has("selectFreeScopes"),
      tab: inner("selectFreeScopes"),
      run: (_, __, tabId = 0) => selectFreeScopesOnPage(tabId),
    },
  ];
}

function browserEffects(host: EffectHost): Effect<Cell>[] {
  return [
    {
      name: "browser.info",
      match: (value) => value.browserInfo === true,
      run: async (cell) => {
        const clientInstanceId = cell.identity.clientInstanceId;
        const connection = cell.run.connection;
        const browser = {
          clientInstanceId,
          browserRunId: cell.identity.browserRunId,
          focused: true,
          ...(connection
            ? { hostName: connection.hostName, profileName: connection.profileName }
            : {}),
        };
        return {
          clientInstanceIds: [clientInstanceId],
          browsers: [browser],
          ...(connection
            ? { hostName: connection.hostName, profileName: connection.profileName }
            : {}),
        };
      },
    },
    {
      name: "job.start",
      match: has("job"),
      run: (cell, value) => jobCall(cell, value.job as Value),
    },
    {
      name: "job.progress",
      match: has("progress"),
      run: (cell, value) => progressCall(host, cell, value),
    },
    {
      name: "tab.reset",
      match: (value) => value.tabs === "reset" || value.session === "close",
      run: (cell) => resetCall(cell),
    },
    {
      name: "tab.reap",
      match: named("session", "reap"),
      run: (cell) => reapChatPopups(cell.run.chatId).then((closed) => ({ closed })),
    },
    {
      name: "tab.close",
      match: named("tabs", "close"),
      run: (cell, value) => closeTabCall(cell.run.chatId, value),
    },
    {
      name: "tab.park",
      match: named("tabs", "park", "parkIdle"),
      run: (cell, value) =>
        value.tabs === "parkIdle"
          ? parkIdleCall((value.options ?? {}) as object)
          : parkTabCall(cell.run.chatId, value),
    },
    {
      name: "tab.front",
      match: named("tabs", "front"),
      // Background mode holds a normal run's bringToFront back; Work in front still fronts.
      // Only an explicit {bringToFront: true} from the caller fronts past the hold: the one
      // sanctioned focus-steal, for sign-in / password-manager autofill, never implied.
      run: async (_, value) =>
        bringTabToFront(
          value,
          undefined,
          await currentFocusPolicy(value.bringToFront === true ? { explicitForeground: true } : {}),
        ),
    },
    {
      name: "browser.settings",
      match: named("settings", "get", "set"),
      run: (_, value) => settingsCall(value),
    },
    {
      name: "extension.reload",
      // browserkit update: reload the extension once this answer is on its way.
      match: named("extension", "reload"),
      run: async () => {
        setTimeout(() => chrome.runtime.reload(), 300);
        return { reloading: true };
      },
    },
    { name: "browser.windows", match: named("windows"), run: (_, value) => windowsCall(value) },
    {
      name: "browser.tabGroups",
      match: named("tabGroups"),
      run: (_, value) => tabGroupsCall(value),
    },
    {
      name: "browser.library",
      match: (value) => isLibraryRequest(value),
      run: (_, value) => libraryCall(value),
    },
    {
      name: "page.guard",
      match: has("guard"),
      run: async (_, value) => pageGuard(value.guard),
    },
  ];
}

// Visual, media-tap and workspace claws: each opens its DevTools channel only when called.
function clawEffects(): Effect<Cell>[] {
  return [
    {
      name: "page.visual",
      match: named("visual"),
      tab: target,
      run: (_, value, tabId = 0) => visualEffect(value, tabId),
    },
    {
      name: "page.mediaTap",
      match: named("mediaTap"),
      tab: target,
      run: (_, value, tabId = 0) => mediaTapEffect(value, tabId),
    },
    {
      name: "page.pip",
      match: named("pip"),
      tab: target,
      run: (_, value, tabId = 0) => pipEffect(value, tabId),
    },
    {
      name: "browser.workspaces",
      match: (value) => named("workspaces")(value) || named("suspension")(value),
      run: (_, value) => workspacesEffect(value),
    },
  ];
}

/**
 * Every effect a cell can ask for, secrets first so nothing else can claim a secret request.
 * Throws at startup unless they match their declarations in kernel-effects.ts.
 */
export function cellEffects(host: EffectHost): Effect<Cell>[] {
  const effects = [
    ...secretEffects(host),
    ...webEffects(host),
    ...tabEffects(host),
    ...browserEffects(host),
    ...clawEffects(),
  ];
  checkDeclared(effects);
  return effects;
}

async function progressCall(host: EffectHost, cell: Cell, value: Value): Promise<unknown> {
  const job = jobs.get(cell.run.cellId);
  if (job !== cell) return host.callCore(cell, value);
  const progress = value.progress as { done?: unknown; total?: unknown; label?: unknown };
  job.progress = {
    done: Math.max(0, Number(progress.done) || 0),
    total: Math.max(0, Number(progress.total) || 0),
    ...(typeof progress.label === "string" ? { label: progress.label.slice(0, 200) } : {}),
  };
  void saveJobs();
  return { ok: true };
}

async function quietCall(
  tabId: number,
  request: { enabled?: unknown; ads?: unknown },
): Promise<unknown> {
  const enabled = request.enabled !== false;
  if (enabled) await enableQuietTab(tabId, { ads: request.ads === true });
  else await disableQuietTab(tabId);
  return { quiet: enabled };
}

async function resetCall(cell: Cell): Promise<unknown> {
  cancelJobs(cell.run.chatId);
  await toOffscreen({
    target: "graft-code-offscreen",
    kind: "stopJobs",
    chatId: cell.run.chatId,
  }).catch(() => undefined);
  return resetChatTabs(cell.run.chatId);
}

/**
 * A sign-up held back on its email check is saved once the code went in or the link opened and
 * the page moved past the check; `saved` on the result says how that went.
 */
async function withVerifiedSave<T>(
  tabId: number,
  work: Promise<T>,
  ask: (request: unknown) => Promise<unknown>,
): Promise<T> {
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? "";
  const result = await work;
  const done = isObject(result) && (result.filled === true || result.opened === true);
  if (!done) return result;
  const outcome = await finishVerifiedSignup(tabId, ask).catch(() => undefined);
  if (outcome) return { ...(result as object), saved: outcome } as T;
  // No password sign-up was waiting: an email code or link was the whole sign-in.
  const saved = await rememberPasswordless(tabId, url, result, ask).catch(() => false);
  return saved ? ({ ...(result as object), saved: "saved" } as T) : result;
}
