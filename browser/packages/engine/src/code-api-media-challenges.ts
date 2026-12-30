// Media and bot checks in browser code: page.media.inspect (what is playing), page.challenges
// (bot checks, captchas, blocks and sign-in walls, also noted in bu.state), bu.handoff's wait
// for a check to clear, and the page's WebMCP tools. Page-side functions are self-contained.

export const browserMediaChallengesApi = `
// Page-side: every video and audio element, playing first, with the page's media session.
function __pageMedia() {
  var roots = [document], els = [];
  while (roots.length) {
    var root = roots.shift();
    els.push(...root.querySelectorAll('video,audio'));
    for (var el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  var clock = (s) => {
    if (s === Infinity) return 'live';
    if (!isFinite(s)) return '?';
    s = Math.floor(s);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rest = String(s % 60).padStart(2, '0');
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + rest : m + ':' + rest;
  };
  var media = els.map((el) => {
    var r = el.getBoundingClientRect();
    var rawSrc = String(el.currentSrc || el.src || '');
    var safeSrc = rawSrc;
    try {
      var parsed = new URL(rawSrc);
      for (var k of [...parsed.searchParams.keys()]) {
        if (/^(x-amz-(signature|credential|security-token|algorithm|signedheaders|token)|x-goog-(signature|credential|security-token|token)|signature|policy|key-pair-id|expires|sig|sv|se|sp|sr|st|hdnts|hdnea|wmsauthsign|token|access_token|refresh_token|id_token|auth|jwt|cookie|session|api_?key|secret|password|key|code|state)$/i.test(k)) {
          parsed.searchParams.set(k, '[redacted]');
        }
      }
      parsed.username = ''; parsed.password = ''; parsed.hash = '';
      safeSrc = parsed.href;
    } catch {}
    var isProtected = Boolean(el.mediaKeys || (el.dataset && el.dataset.drm));
    return {kind: el.tagName.toLowerCase(), playing: !el.paused && !el.ended && el.readyState > 2, paused: el.paused, ended: el.ended,
      at: clock(el.currentTime) + ' / ' + clock(el.duration), currentTime: Math.round(el.currentTime * 10) / 10,
      duration: isFinite(el.duration) ? Math.round(el.duration * 10) / 10 : null, muted: el.muted, volume: Math.round(el.volume * 100) / 100,
      rate: el.playbackRate, visible: r.width > 0 && r.height > 0, size: Math.round(r.width) + 'x' + Math.round(r.height),
      src: safeSrc.slice(0, 200), protected: isProtected, ...(isProtected ? {unavailableReason: 'drm_protected'} : {}), ...(el.getAttribute('aria-label') || el.title ? {label: el.getAttribute('aria-label') || el.title} : {})};
  });
  media.sort((a, b) => Number(b.playing) - Number(a.playing) || Number(b.visible) - Number(a.visible));
  var meta = navigator.mediaSession && navigator.mediaSession.metadata;
  return {title: document.title, ...(meta ? {session: {title: meta.title, artist: meta.artist, album: meta.album, state: navigator.mediaSession.playbackState}} : {}), media: media.slice(0, 20)};
}
async function __mediaManifest(target) {
  var scrubHeaders = (headers) => {
    var out = {};
    for (var [k, v] of Object.entries(headers || {})) {
      if (/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-amz-security-token|x-goog-security-token|x-csrf-token|x-xsrf-token)$/i.test(k)) out[k] = '[redacted]';
      else out[k] = String(v || '');
    }
    return out;
  };
  var scrubUrl = (raw) => {
    try {
      var u = new URL(String(raw || ''));
      for (var k of [...u.searchParams.keys()]) {
        if (/^(x-amz-(signature|credential|security-token|algorithm|signedheaders|token)|x-goog-(signature|credential|security-token|token)|signature|policy|key-pair-id|expires|sig|sv|se|sp|sr|st|hdnts|hdnea|wmsauthsign|token|access_token|refresh_token|id_token|auth|jwt|cookie|session|api_?key|secret|password|key|code|state)$/i.test(k)) u.searchParams.set(k, '[redacted]');
      }
      u.username = ''; u.password = ''; u.hash = '';
      return u.href;
    } catch { return String(raw || ''); }
  };
  for (var [extension, kind] of [['.m3u8', 'hls'], ['.mpd', 'dash']]) {
    var entries = await __call({network:'list', target, match: extension}).catch(() => []);
    var hit = entries.find((entry) => String(entry.url || '').toLowerCase().includes(extension));
    if (!hit) continue;
    var full = await __call({network:'get', target, id:hit.id}).catch(() => undefined);
    return {
      kind,
      url: scrubUrl((full && full.url) || hit.url),
      mimeType: (full && full.mimeType) || hit.mimeType || null,
      requestHeaders: scrubHeaders((full && full.requestHeaders) || {}),
      responseHeaders: scrubHeaders((full && full.responseHeaders) || {}),
    };
  }
  return null;
}
async function __mediaInspect(target) {
  var result = await browser.page(target).inspect(__pageMedia);
  // Embedded players (YouTube, Vimeo, Spotify) play inside their own iframe.
  for (var frame of await __otherFrames(target)) {
    var inFrame = await frame.evaluate(__pageMedia).catch(() => null);
    if (inFrame && inFrame.media.length) result.media.push(...inFrame.media.map((m) => ({...m, frame: String(frame.url).slice(0, 120), frameTitle: inFrame.title})));
  }
  result.media.sort((a, b) => Number(b.playing) - Number(a.playing) || Number(b.visible) - Number(a.visible));
  var first = result.media[0], name = (result.session && result.session.title) || (first && first.frameTitle) || result.title;
  result.summary = first && first.playing ? 'playing ' + first.kind + ' ' + first.at + (first.muted ? ' (muted)' : '') + ': ' + name
    : first ? 'nothing playing (' + first.kind + ' ' + (first.ended ? 'ended' : 'paused') + ' at ' + first.at + ')' : 'no video or audio on the page';
  return result;
}

// Page-side: bot checks, captchas, blocks, rate limits and sign-in walls on the page.
function __pageChallenge() {
  var title = document.title || '', body = document.body ? String(document.body.innerText || '').slice(0, 4000) : '';
  var short = body.length < 2500, head = title + ' ' + body.slice(0, 400);
  var shown = (el) => { var r = el.getBoundingClientRect(); return r.width > 30 && r.height > 30 && getComputedStyle(el).visibility !== 'hidden'; };
  var frames = [...document.querySelectorAll('iframe')].filter(shown).map((f) => f.src || '');
  var frame = (pattern) => frames.find((src) => pattern.test(src) && !/size=invisible/.test(src));
  var has = (selector) => Boolean(document.querySelector(selector));
  var found = [], add = (kind, provider, evidence) => found.push({kind, provider, evidence: String(evidence).slice(0, 100)});
  if (/just a moment|attention required|checking your browser/i.test(title) || has('#challenge-form,#cf-challenge-running,#challenge-stage') ||
      (short && /verify you are human|checking if the site connection is secure/i.test(body))) add('bot-check', 'Cloudflare', title || 'challenge page');
  if (frame(/captcha-delivery\\.com/)) add('captcha', 'DataDome', 'DataDome check');
  if (has('#px-captcha') || (short && /press (&|and) hold/i.test(body))) add('captcha', 'PerimeterX', 'press-and-hold check');
  var bframe = frame(/recaptcha\\/(api2|enterprise)\\/bframe/);
  if (bframe) add('captcha', 'reCAPTCHA', 'image challenge open');
  else if (has('[name="g-recaptcha-response"]') || frame(/recaptcha\\/(api2|enterprise)\\/anchor/) || has('[role=checkbox][aria-label*="robot" i]')) add('captcha', 'reCAPTCHA', 'checkbox');
  if (frame(/hcaptcha\\.com/) || has('[name="h-captcha-response"]')) add('captcha', 'hCaptcha', 'hCaptcha widget');
  if (!found.some((c) => c.provider === 'Cloudflare') && (frame(/challenges\\.cloudflare\\.com/) || has('[name="cf-turnstile-response"]'))) add('captcha', 'Cloudflare Turnstile', 'Turnstile widget');
  if (frame(/arkoselabs|funcaptcha/)) add('captcha', 'Arkose', 'puzzle');
  if (location.pathname.startsWith('/sorry/') || /unusual traffic from your computer/i.test(body)) add('bot-check', 'Google', 'unusual traffic page');
  if (/access denied/i.test(title) && /reference ?#|edgesuite/i.test(body)) add('blocked', 'Akamai', 'Access Denied with a reference number');
  else if (short && /you have been blocked|request (was )?blocked|access (to this page )?(has been )?denied|403 forbidden/i.test(head)) add('blocked', location.hostname, title || body.slice(0, 80));
  if (short && /it'?s rush hour/i.test(body) && (/traffic is piling up/i.test(body) || /503|service unavailable/i.test(title))) add('rate-limit', location.hostname, 'rush hour');
  else if (short && /we(?:'re| are) (?:experiencing|facing|seeing) (?:heavy|high|a lot of) traffic/i.test(body)) add('rate-limit', location.hostname, 'heavy traffic');
  else if (short && /too many requests|rate limit(ed)?|error 429/i.test(head)) add('rate-limit', location.hostname, title || body.slice(0, 80));
  var password = [...document.querySelectorAll('input[type=password]')].some(shown);
  if (password && (/(log|sign)[-_]?in|auth|session/i.test(location.pathname + location.search) || /sign in|log in|login/i.test(title))) add('login', location.hostname, 'sign-in form');
  var seen = new Set();
  return found.filter((c) => { var key = c.kind + '|' + c.provider; if (seen.has(key)) return false; seen.add(key); return true; });
}
var __CHALLENGE_ADVICE = {
  'bot-check': 'It often clears by itself: wait a few seconds once. If it stays, bu.handoff() so the user can pass it; never retry in a loop.',
  captcha: 'A check or puzzle (image grid, slider, distorted text, audio): try passing it yourself a few times (up to 3 tries) before handing off — inspect with page.widgetShot() or page.screenshot() and use page.clickAt, page.drag or typing, or try refreshing for an easier challenge, switching to its audio/accessibility option, or using an alternate route (such as Google sign-in) if available. Only if it still does not clear, call bu.handoff(message, {wait: true}) so the user can finish it and continue once it is gone.',
  'captcha-touch': 'A one-touch check: try it like a person with page.clickAt on the checkbox (page.hold(target, {ms}) or page.holdAt(x, y, {ms}) for press-and-hold), then wait a few seconds. If a puzzle opens or the check stays, try solving it a few times (up to 3 tries) with page.widgetShot() / page.screenshot(), a refreshed/audio/accessibility challenge, or an alternate route before calling bu.handoff(message, {wait: true}).',
  blocked: 'The site refused this request; repeating it will not help. Use another route (its API, another source) or tell the user.',
  'rate-limit': 'Slow down: wait before the next request and stop parallel requests to this site.',
  login: "The user is signed out here: await bu.signIn() signs in with Chrome's saved login and a Fast OTP code read from the user's signed-in webmail tab (it returns {signedIn, reason}); if it cannot (reason NO_SAVED_LOGIN, NEEDS_CODE, PHONE_ONLY, GOOGLE_SIGN_IN_NEEDED), bu.handoff('Please sign in') and continue after; reason CAPTCHA: try passing the check yourself first (up to 3 tries), then bu.signIn() again.",
};
var __ONE_TOUCH = new Set(['checkbox', 'Turnstile widget', 'press-and-hold check']);
function __challengeAdvice(c) {
  if (c.kind === 'captcha' && __ONE_TOUCH.has(c.evidence)) return __CHALLENGE_ADVICE['captcha-touch'];
  return __CHALLENGE_ADVICE[c.kind];
}
var __challengeSeen = new Set();
async function __challenges(target) {
  var found = await browser.page(target).peek(__pageChallenge).catch(() => []);
  return (found || []).map((c) => ({...c, advice: __challengeAdvice(c)}));
}
// bu.handoff(message, {wait: true}): the user passes a bot check or captcha in the tab and the
// cell carries on by itself once the check is gone (or they click Done), with no new message.
// Without a check on the page it is a plain hand-off that ends on Done.
async function __handoffUntilClear(message, target, options) {
  var started = Date.now(), limit = Math.min(Number(options.timeoutMs) || 600000, 1800000);
  // A tab the debugger cannot reach (another extension holds it, a challenge page drops it) still
  // hands off: the card and the chat need no page, and it ends on the user's Done or when a later
  // probe sees the check gone.
  // A probe that could not run is not a cleared check: undefined, never [] (Stack Overflow: a
  // blocked debugger read as "cleared" ended the hand-off at once).
  var probe = async () => {
    try { return await browser.page(target).peek(__pageChallenge) || []; }
    catch (error) { return /DEBUGGER_DETACHED|blocked by another extension/.test(String(error && error.message)) ? undefined : null; }
  };
  var first = await probe();
  // Unknown (the probe could not run) counts as present, so a later probe can still see it clear.
  var present = first === undefined || Boolean(first && first.length);
  var handle;
  try { handle = await bu.handoff(message, {target, selector: options.selector, start: true, kind: options.kind || 'captcha'}); }
  catch (error) {
    if (!/DEBUGGER_DETACHED|blocked by another extension/.test(String(error && error.message))) throw error;
    handle = await bu.handoff(message, {target, start: true, kind: options.kind || 'captcha'});
  }
  if (handle && typeof handle === 'object' && handle.blocked === true)
    return {solved: false, by: 'blocked', blocker: handle, waitedMs: Date.now() - started};
  var outcome = null;
  var waiting = handle.wait().then(() => { outcome = outcome || 'done'; }, () => { outcome = outcome || 'cancelled'; });
  while (!outcome && Date.now() - started < limit) {
    await new Promise((done) => setTimeout(done, 2000));
    if (outcome || !present) continue;
    var left = await probe();
    if (Array.isArray(left) && !left.length) outcome = 'cleared';
  }
  if (!outcome) outcome = 'timeout';
  if (outcome === 'cleared' || outcome === 'timeout') await handle.cancel().catch(() => {});
  await Promise.race([waiting, new Promise((done) => setTimeout(done, 3000))]);
  __states.delete(__key(target));
  return {solved: outcome === 'cleared' || outcome === 'done', by: outcome, waitedMs: Date.now() - started};
}
// A click or fill blocked by a cookie or privacy notice (MyAnimeList: covered by dialog "Privacy")
// clears the notice once, rejecting first (page.overlays.dismiss), and runs the step again before
// the cover error reaches the agent. Any other cover still fails as it did.
var __CONSENT_COVER = /(?:TARGET_BLOCKED|ELEMENT_OBSCURED)[\\s\\S]*covered by[^"]*"[^"]*(cookie|privacy|consent|gdpr|datenschutz|tracking)/i;
var __consentClearing = false;
async function __pastConsent(step, run) {
  try { return await run(); }
  catch (error) {
    var input = ['click', 'fill', 'hold', 'press'].includes(step && step.op) || (step && step.op === 'frames' && ['click', 'fill'].includes(step.action));
    if (!input || !step.target || __consentClearing || !__CONSENT_COVER.test(String(error && error.message))) throw error;
    __consentClearing = true;
    var cleared = await __dismissOverlays(step.target, {}).catch(() => null).finally(() => { __consentClearing = false; });
    if (!cleared || !(cleared.dismissed || []).length) throw error;
    console.log('[ok] closed the cookie/privacy notice covering the page (' + cleared.dismissed.length + '), then tried again');
    return run();
  }
}
// A short page that is still checking the browser, with nothing for a person to click or type.
// The words and the markup are the signal. A vendor name is not.
function __challengeGate() {
  var title = document.title || "";
  var body = document.body ? String(document.body.innerText || "").slice(0, 4000) : "";
  var compact = body.replace(/\\s+/g, " ").trim();
  var text = (title + "\\n" + compact).toLowerCase();
  var short = compact.length < 2500;
  var shown = function (el) {
    var rect = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    return rect.width > 8 && rect.height > 8 && style.visibility !== "hidden" && style.display !== "none";
  };
  var controls = document.body
    ? [...document.body.querySelectorAll("input, textarea, select, button, [role=checkbox], [role=button]")].filter(shown)
    : [];
  var asks = /press (&|and) hold|verify you are human|i am human|click to verify|not a robot|complete the captcha|are you a robot/.test(text);
  var waiting = /just a moment|checking your browser|please wait|one moment|verifying your|attention required|un instant|einen moment|security check|checking if the site connection is secure/.test(text);
  var marked = false;
  if (short && document.body) {
    var nodes = document.body.querySelectorAll("[id], [class], iframe");
    for (var i = 0; i < nodes.length && i < 400; i++) {
      var className = nodes[i].className && nodes[i].className.baseVal || nodes[i].className || "";
      var name = String(nodes[i].id || "") + " " + String(className) + " " + String(nodes[i].getAttribute ? nodes[i].getAttribute("src") || "" : "");
      if (/\\bchallenge\\b/i.test(name)) { marked = true; break; }
    }
  }
  return {nonInteractive: Boolean(short && !asks && !controls.length && (waiting || marked)), evidence: String(title || compact).slice(0, 80)};
}
// A page that checks the browser by itself gets up to 15s to finish before it is reported.
async function __waitOutChallenge(target) {
  var gate = await browser.page(target).inspect(__challengeGate).catch(() => null);
  if (!gate || !gate.nonInteractive) return null;
  var deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 400));
    var next = await browser.page(target).inspect(__challengeGate).catch(() => null);
    if (!next || !next.nonInteractive) return null;
    gate = next;
  }
  return gate;
}
// After openTab or goto: wait out a non-interactive check, then say what is still in the way.
async function __noteChallenge(target, url) {
  var gate = await __waitOutChallenge(target);
  // A short, self-checking interstitial counts even when __pageChallenge named nothing.
  if (gate && gate.nonInteractive) await __call({humanInput: {target}}).catch(() => {});
  var note = await __challengeNote(target, url, 'open').catch(() => '');
  if (!note && gate && gate.nonInteractive)
    note = "challenge: bot-check (page, " + gate.evidence + "). " + __CHALLENGE_ADVICE["bot-check"];
  if (note) console.log('[warn] ' + note.split('\\n').join('\\n[warn] ') + ' (or bu.handoff(message, {wait: true}) and continue when it clears)');
  // Domain entry: per-site notes and one-line site.* contracts arrive here, once.
  var domain = await __domainNote(url).catch(() => '');
  if (domain) console.log('[site] ' + domain.split('\\n').join('\\n[site] '));
}
// A line for bu.state (and one for opening the page), once per page and kind.
async function __challengeNote(target, url, scope = 'state') {
  var found = await __challenges(target), lines = [];
  // A page is scoring the browser now: keep human-like timing on for this tab until it closes.
  if (found.length) await __call({humanInput: {target}}).catch(() => {});
  for (var c of found) {
    var key = scope + '|' + __key(target) + '|' + String(url).split('#')[0] + '|' + c.kind + '|' + c.provider;
    if (__challengeSeen.has(key)) continue;
    __challengeSeen.add(key);
    lines.push('challenge: ' + c.kind + ' (' + c.provider + ', ' + c.evidence + '). ' + c.advice);
  }
  if (__challengeSeen.size > 200) __challengeSeen.clear();
  return lines.join('\\n');
}
// WebMCP detection/calling, page-side and self-contained (inspect serializes the
// function alone). Chrome surface, honestly: the imperative WebMCP API is an origin
// trial in Chrome 149 on navigator.modelContext, moving to document.modelContext in
// Chrome 150 (navigator kept as a deprecated alias, then removed). It is NOT in
// stable Chrome-for-Testing builds, and a page's registered tools are not enumerable
// from page JS unless the context exposes getTools(), so absence here means "no
// detectable native tools" and the caller falls back to compiled abilities
// (site.run / siteMapper.call) through the same page.webmcp.tryCall interface.
// Precedence: native page WebMCP tool > compiled ability/operation > DOM interaction.
// Listing bounds (Tier 2 #9): at most 100 tools and 32 KiB of serialized descriptions/
// schemas; the rest are counted as dropped, never silently sent whole. The contextKey
// (source + page href) pins a listing to the document it was read from: a navigation
// between list and call invalidates the call instead of running the new page's tool.
// Bounds and key are computed inside each page-side function because inspect serializes
// the function alone; a sibling helper or constant would not travel with it.
async function __pageWebmcpList() {
  var fromDocument = typeof document !== "undefined" ? document.modelContext : undefined;
  var ctx = fromDocument || (typeof navigator !== "undefined" ? navigator.modelContext : undefined) || null;
  var source = fromDocument ? "document" : (ctx ? "navigator" : null);
  var href = "";
  try { href = (typeof location !== "undefined" && location.href) || ""; } catch {}
  var contextKey = String(source || "none") + "@" + href;
  var unavailable = {available: false, apiPresent: Boolean(ctx), source, contextKey, tools: [], note: "this page registers no WebMCP tools (WebMCP is Chrome-gated: 149 origin trial on navigator.modelContext, 150+ document.modelContext; fall back to compiled abilities)"};
  if (!ctx || typeof ctx.getTools !== "function") return unavailable;
  var tools = await Promise.resolve(ctx.getTools()).catch(() => []);
  if (!tools || typeof tools.length !== "number") return unavailable;
  var seen = new Set();
  var listed = [];
  for (var tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) continue;
    if (tool.window && tool.window !== window) continue;
    var key = tool.name.slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    listed.push(tool);
  }
  if (!listed.length) return unavailable;
  var describe = (tool) => {
    var out = {name: String(tool.name).slice(0, 120), description: String(tool.description || "").slice(0, 1000)};
    if (tool.title) out.title = String(tool.title).slice(0, 200);
    if (tool.inputSchema && typeof tool.inputSchema === "object") {
      var encoded = "";
      try { encoded = JSON.stringify(tool.inputSchema); } catch {}
      out.inputSchema = encoded.length <= 4000 ? tool.inputSchema : {type: "object", truncated: true};
    }
    if (tool.annotations && typeof tool.annotations === "object") {
      var hints = {};
      if (typeof tool.annotations.readOnlyHint === "boolean") hints.readOnlyHint = tool.annotations.readOnlyHint;
      if (typeof tool.annotations.destructiveHint === "boolean") hints.destructiveHint = tool.annotations.destructiveHint;
      if (Object.keys(hints).length) out.annotations = hints;
    }
    return out;
  };
  var described = [];
  var bytes = 0;
  var dropped = 0;
  for (var candidate of listed) {
    if (described.length >= 100) { dropped += 1; continue; }
    var entry = describe(candidate);
    var size;
    try { size = JSON.stringify(entry).length; } catch { size = 0; }
    if (described.length && bytes + size > 32768) { dropped += 1; continue; }
    bytes += size;
    described.push(entry);
  }
  var out = {available: true, apiPresent: true, source, contextKey, tools: described};
  if (dropped) { out.truncated = true; out.droppedTools = dropped; }
  return out;
}
async function __pageWebmcpCall(arg) {
  var fromDocument = typeof document !== "undefined" ? document.modelContext : undefined;
  var ctx = fromDocument || (typeof navigator !== "undefined" ? navigator.modelContext : undefined) || null;
  var source = fromDocument ? "document" : (ctx ? "navigator" : null);
  var href = "";
  try { href = (typeof location !== "undefined" && location.href) || ""; } catch {}
  var contextKey = String(source || "none") + "@" + href;
  if (arg && arg.contextKey && arg.contextKey !== contextKey)
    return {available: Boolean(ctx), source, contextKey, name: arg.name, error: "WEBMCP_CONTEXT_CHANGED", note: "the page navigated since the tool list was read; list tools again before calling"};
  if (!ctx || typeof ctx.getTools !== "function") return {available: false, apiPresent: Boolean(ctx), source, contextKey, tools: [], error: "WEBMCP_UNAVAILABLE", note: "this page registers no WebMCP tools"};
  try {
    var tools = await Promise.resolve(ctx.getTools());
    var tool = (tools || []).find((item) => item && item.name === arg.name && (!item.window || item.window === window));
    if (!tool) return {available: true, source, name: arg.name, error: "tool not found: " + arg.name};
    var input = arg.input || {};
    var run;
    if (typeof tool.execute === "function") run = tool.execute(input);
    else if (typeof ctx.executeTool === "function") run = ctx.executeTool(tool, JSON.stringify(input));
    else if (typeof ctx.invokeTool === "function") run = ctx.invokeTool(arg.name, input);
    else return {available: true, source, name: arg.name, error: "WebMCP context has no execute path (tool.execute / executeTool / invokeTool)"};
    var ms = Math.max(250, Math.min(30000, Number(arg.timeoutMs) || 10000));
    var timeout = new Promise((resolve) => setTimeout(() => resolve({__webmcpTimeout: true}), ms));
    var result = await Promise.race([Promise.resolve(run), timeout]);
    if (result && result.__webmcpTimeout) return {available: true, source, name: arg.name, error: "webmcp timeout"};
    return {available: true, source, name: arg.name, result};
  } catch (error) {
    return {available: true, source, name: arg.name, error: String(error && error.message || error)};
  }
}
// One interface over native WebMCP and compiled abilities, with the precedence
// above: tryCall(name, input, fallback) runs the native tool when the page has
// one; only when it is unavailable, missing or errored does fallback(input) run
// (typically (inputs) => site.run(name, inputs) or siteMapper.call(...)).
// Reading changes nothing on either path until a call is made.
var __WEBMCP_PRECEDENCE = "precedence: native page WebMCP tool > compiled site ability/operation (site.run / siteMapper.call) > DOM interaction";
async function __webmcpTry(target, name, input = {}, fallback) {
  // List first so the call is pinned to this document (contextKey): a navigation between
  // the two reads surfaces as WEBMCP_CONTEXT_CHANGED and falls back instead of running a
  // same-named tool on the new page.
  var listed = await browser.page(target).inspect(__pageWebmcpList).catch(() => null);
  var native = listed && listed.available
    ? await browser.page(target).inspect(__pageWebmcpCall, {name, input, contextKey: listed.contextKey}).catch((error) => ({available: false, error: String(error && error.message || error)}))
    : {available: false, error: listed && listed.available === false && listed.apiPresent ? "tool not found: " + name : "WEBMCP_UNAVAILABLE"};
  if (native && native.available && !("error" in native)) return {via: "webmcp", name, source: native.source || null, result: native.result};
  var why = (native && native.error) || (native && native.note) || "WEBMCP_UNAVAILABLE";
  if (typeof fallback === "function") {
    var value = await fallback(input);
    return {via: "fallback", name, webmcpError: why, result: value};
  }
  return {via: "none", name, available: Boolean(native && native.available), error: why, note: "no native WebMCP tool and no fallback given; use a compiled ability through the same interface: page.webmcp.tryCall(name, input, (i) => site.run(name, i))"};
}
async function __webmcpList(target) {
  var listed = await browser.page(target).inspect(__pageWebmcpList).catch(() => ({available: false, apiPresent: false, source: null, tools: [], note: "WebMCP detection failed"}));
  return {...listed, precedence: __WEBMCP_PRECEDENCE, ...(listed.available ? {} : {fallback: "compiled abilities: site.run(name, inputs) or siteMapper.call(site, operation, params)"})};
}
function __extendPageControls(target, base) {
  return Object.assign(base, {
    controls: Object.freeze({
      // Form fields with label, value, options, checked, min/max, required, disabled, invalid, group, frame.
      inspect: (options = {}) => __controlsList(target, options),
      // Fields plus buttons, links, tabs and menu items; {query} narrows by text.
      directory: (options = {}) => __controlsList(target, {...(typeof options === 'string' ? {query: options} : options), actions: true}),
    }),
    batch: (steps, options = {}) => __batch(target, steps, options),
    // Typed forms in one call: [{selector, id, name, action, method, fields: [{name, label, labelSource, type, currentValue, options, checked, required, placeholder, group}], submit: {text, name, type, tag, disabled} | null}]. Visible, enabled forms and fields only (open shadow roots included); {hidden, disabled} include the rest flagged, {selector|id|name} picks one form. Distinct from page.forms(), which returns JSON Schema.
    form: (options = {}) => __formListPage(target, options || {}),
    fillForm: (values, options = {}) => __fillForm(target, values, options),
    // The same as bu.signIn/fillProfile/fillCode, aimed at this tab.
    signIn: (options = {}) => bu.signIn({...options, target}),
    fillProfile: (options = {}) => bu.fillProfile({...options, target}),
    fillCode: (options = {}) => bu.fillCode({...options, target}),
    overlays: Object.freeze({dismiss: (options = {}) => __dismissOverlays(target, options)}),
    // Age, terms, region and "click to enter" gates, besides cookies: click the affirmative
    // control, return {gate, clicked}.
    enterSite: (options = {}) => __enterSite(target, options),
    // page.media() returns every manifest this tab (and its frames/workers) requested, parsed:
    // {masters: [{url, variants: [{width, height, bandwidth, codecs, url}]}], playlists, headers}.
    media: Object.assign(async (options = {}) => __call({media:{target, ...options}}), {
      inspect: () => __mediaInspect(target),
      // The first HLS (.m3u8) or DASH (.mpd) manifest this tab requested, with its headers.
      manifest: () => __mediaManifest(target),
      ...__visualMediaTap(target),
    }),
    ...__extendPageVisualMediaClaws(target),
    challenges: async () => __challenges(target),
    // The user points at elements (with optional notes): {status, picks: [{selector, role, name, tag, text, rect, note}]}.
    pick: (options = {}) => __pick(target, options),
    webmcp: Object.freeze({
      // Detect the page's native WebMCP tools: {available, apiPresent, source, tools, precedence, fallback?}.
      detect: () => __webmcpList(target),
      list: () => __webmcpList(target),
      call: (name, input = {}, options = {}) => browser.page(target).inspect(__pageWebmcpCall, {name, input, timeoutMs: options.timeoutMs, contextKey: options.contextKey}),
      // Native tool first, compiled-ability fallback through the same interface (see __webmcpTry).
      tryCall: (name, input = {}, fallback) => __webmcpTry(target, name, input, fallback),
    }),
  });
}
`;
