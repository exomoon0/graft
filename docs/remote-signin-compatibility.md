# Remote sign-in compatibility: password managers, screencast and passkeys

This is the public compatibility matrix for signing in to a remote Chrome profile with Graft.
Graft never automatically copies cookies, session storage, tokens or passwords between hosts.
The only credential path is explicit, approval-gated scoped per-site carryover (single site +
auth subdomains, encrypted ephemeral envelope, exclusions fail closed, observed verification and
automatic live hand-off fallback). Otherwise the remote Chrome's own authorized password manager
or the person at the hand-off completes the sign-in.

## 1. Screencast visibility matrix

CDP `Page.startScreencast` paints the page's own render tree inside the tab. Anything outside
that render tree (browser chrome, Chrome-native dialogs, OS prompts) is not captured and cannot
be driven through a remote viewer.

| Surface | In screencast | Support | What to do |
| --- | --- | --- | --- |
| Page sign-in forms (username, password, OTP, consent) | Yes | Works | Type and click directly; fenced pointer and keyboard input reaches the page. |
| Password-manager menu painted inside the tab (closed shadow root or extension iframe) | Yes | Works | Graft can list suggestions over the protocol and ask the person to choose when several accounts exist; a single suggestion is clicked directly. |
| Toolbar extension popup / browser-chrome popover | No | Limited | Toolbar UI is outside the tab. Open the password manager's full page as a remote tab, or answer the structured hand-off choice; the popup itself stays local to the host. |
| Chrome-native prompts (saved-password dropdown, WebAuthn dialog, permission prompts) | No | Unsupported | Browser UI is not page content. Use the opt-in WebAuthn proxy for passkeys/security keys where a local responder is available, or complete the prompt on the host. |
| OS prompts (Touch ID, keychain, system dialogs) | No | Unsupported | Outside Chrome entirely; no page or extension API can render or drive them remotely. |
| Remote WebAuthn proxy (`chrome.webAuthenticationProxy`) | No (request relay only) | Limited, opt-in | The remote extension can relay create/get requests to a connected local Graft client when the user opts in and grants the optional permission. The local device still completes the ceremony and native pickers are not shown in screencast. |

### Capability detection

The same matrix is exposed as a structured protocol snapshot (`core.signin-capabilities` →
`core.signin-capabilities.result`, schemas in `@browserkit/protocol`). The daemon combines the
static matrix with live detection:

- `no-browser` — no connected browser executor reports status.
- `extension-unsupported` — connected extension does not have `chrome.webAuthenticationProxy`
  available (for example the optional permission is not granted yet).
- `opt-in-required` — the API exists but the user has not enabled the proxy.
- `no-local-client` — proxy attached, but no connected full-scope local Core client can complete
  a ceremony.
- `ready` — proxy attached and at least one local Core client is connected.

Connected extensions also advertise `webauthn-proxy-v1` in their browser inventory capabilities
when the API is available. Existing CLI/MCP request surfaces below remain the source of truth for
opening and guiding a remote tab; the matrix does not promise a surface Graft cannot show.

### Benchmark notes (Oracle aarch64 headless Chromium, Chrome 159.0.8154.6)

Measured against a synthetic page with a username/password form and an in-tab absolutely
positioned menu overlay (representing an in-page password-manager menu), viewport 1280×757,
`Page.startScreencast` JPEG quality 80, every frame acknowledged:

| Measurement | Result |
| --- | --- |
| First `Page.screencastFrame` after `Page.startScreencast` | 31 ms, 10.5 KB |
| Frame emitted after showing the in-page overlay | 42 ms, 12.6 KB (overlay present in DOM) |
| Frames while a Chrome-native permission prompt was pending (geolocation) | 0 |
| Frames while the page was unchanged for 1.5 s | 0 |
| Observed frame size range | 10.5–12.6 KB |

The page form and the in-page overlay are captured promptly. The native permission prompt emitted
no page frames, matching the architectural limit that browser-chrome surfaces live outside the
page render tree. On a real display a toolbar popup, Chrome's saved-password dropdown and OS
dialogs likewise never enter the tab render tree, so Graft reports them as `limited`/`unsupported`
instead of pretending they are visible.

Practical fix when a password manager's UI is outside the tab or unreadable: Graft stops instead
of blind-clicking and asks the person with structured hand-off choices, or the person opens the
manager's full page in a remote tab the screencast can capture.

## 2. Password-manager multi-account behavior

When the user opts in (`graft settings set passwordManagerAutofill=true`), `bu.signIn` and
`chromeFill` no longer click the first suggestion blindly:

- **One visible suggestion:** clicked directly.
- **Several visible suggestions:** an exact (or unique partial) match for the requested `account`
  is clicked. Otherwise the engine asks through the hand-off choice card (`select` callback) and
  stops with `CHOOSE_ACCOUNT` if no choice is made.
- **Unreadable menu:** if the overlay is detected but its suggestions cannot be read, or the
  chosen suggestion cannot be clicked, the pick stops with `CHOOSE_ACCOUNT` /
  `CHOICE_NOT_CLICKED` instead of falling through to a coordinate click on an unknown menu.
  Coordinate fallback is used only when no specific account was requested.
- **Identity verification:** after filling, the resulting username must match the requested
  account before anything submits. A mismatch returns `AUTOFILL_IDENTITY_MISMATCH` and leaves the
  page unsubmitted.
- **Sign-in results:** `bu.signIn` surfaces `CHOOSE_AUTOFILL_ACCOUNT` and
  `AUTOFILL_IDENTITY_MISMATCH` with the pick source (`overlay` or `menu`) instead of silently
  choosing another account.

Structured choices travel through the engine hand-off card: `human.handoff(message, {options})`
and `bu.handoff(message, {choices})` render one button per choice on the single existing hand-off
card and return the chosen label. Choices are bounded (trimmed, de-duplicated, at most 12 labels
of 120 characters) and answers naming a label not in the request are rejected. Browser inventory
hand-offs include `choices`. Attention and approvals requests carry the message and expected
fields; their `approve` / `deny` actions answer done/cancelled, while a structured choice is
picked by the person on the hand-off card.

## 3. Remote WebAuthn / passkey proxy

Chrome's `chrome.webAuthenticationProxy` API lets a Chrome extension receive WebAuthn
create/get/`isUvpaa` requests and relay them instead of showing a local browser dialog. Graft
wires this as an explicit opt-in:

- **Permission:** `webAuthenticationProxy` is an optional permission in the browserkit manifest only. The
  Chrome Web Store build of Graft does not declare it (see `docs/cws-least-authority-audit.md`). The user opts in with
  `graft settings set webAuthenticationProxy=true` (or `false` to turn it off). Opening the
  extension popup is the user gesture that asks Chrome to grant the optional permission when the
  setting is already on; until granted, the capability reports `extension-unsupported`.
- **Attach lifecycle:** the extension attaches only when the setting is enabled, the API is
  available, and the executor socket is connected. It detaches on disable, executor disconnect
  and worker unload. Chrome allows only one attached extension at a time; attach failures are
  reported as status errors instead of retried blindly.
- **Frames:** the extension sends `browser.webauthn.request` (create/get options JSON or
  `isUvpaa`, bounded to 64 KB), `browser.webauthn.cancel` when the page aborts, and
  `browser.webauthn.status`. The daemon relays `core.webauthn.request` to connected full-scope
  local Core clients; the first valid `core.webauthn.response` wins and is returned as
  `native.webauthn.result`. Other clients receive `core.webauthn.cancel` (`handled`).
- **Disconnects and timeouts:** extension cancellation notifies the local client
  (`extension-canceled`); an executor socket close cancels its pending ceremonies
  (`extension-disconnected`); the last local client leaving fails pending requests with
  `AbortError`; a 120 s relay timeout returns `NotAllowedError` and cancels local clients.
  With no local client connected, requests fail immediately with `NotAllowedError` so pages do
  not hang.
- **Honest limit:** the extension and daemon relay are wired and covered by deterministic tests
  with a fake proxy port and fake sockets, but Graft does not ship a built-in local passkey/OS
  keychain ceremony responder. A local Graft client/bridge must answer `core.webauthn.request`
  with `core.webauthn.response` to complete the ceremony. Native Chrome/OS pickers are still not
  visible in the remote screencast, and no credential is read or stored by the extension.

## 4. CLI and MCP controls for a remote hand-off

The personal agent can open and guide a remote tab through existing structured CLI/MCP
surfaces; every action returns JSON for scripts and agents:

- `graft handoff <tabId> [--public-url <https-base>] [--reconnect-grace <seconds>] [--json]`
  opens a single-use live viewer for one exact tab; while it is open agent steps on that tab
  pause. `graft handoff list [--json]` and `graft handoff stop <id>` manage it. The viewer shows
  the page (including in-page overlays and the hand-off card) and only adds the agent cursor plus
  that card. HTTPS public links enable secure-context WebAuthn/password-manager relay; a viewer
  cookie keeps refresh/prefetch/short socket blips alive inside the grace window.
- `graft approvals [list|check|open|takeover|handback|approve|deny] [--json]` and
  `graft attention [list|check|open|takeover|handback|approve|deny|resolve <id> [--dismiss]]`
  drive the same unified request lifecycle. `resolve` answers done/cancel; structured choices
  are picked by the person on the hand-off card, not through a separate flag.
- MCP `graft_requests` exposes the same actions (`list`, `check`, `open`, `takeover`, `handback`,
  `approve`, `deny`) for agents.
- `graft remote readiness <name> --site <site> --account <account> [--json]`,
  `graft remote doctor <name> [--site <site> --account <account>] [--json]` and MCP
  `graft_remote_readiness` report truthful destination readiness for an explicit site/account
  scope; they never copy cookies or tokens and never switch profiles silently.
- `graft remote carryover <name> --request <id> --site <site> --account <account> [--profile
  <localProfile>] [--json]` and MCP `graft_remote_carryover` perform explicit, approval-gated,
  per-site scoped carryover (human approval of the exact scope in `/approvals` mints a
  server-signed single-use grant bound to hosts/profiles/origins/account/request/expiry; caller
  booleans are ignored; cookies + DOMStorage only, auth subdomains included, excluded sites and
  protected categories fail closed, multi-account switchers fail closed unless separable and
  destination isolation is verified, ephemeral AES-256-GCM envelope, truthful observed-account
  verification, automatic live hand-off fallback on DBSC/rejection/2FA); receipts are redacted.
  `graft remote exclude|unexclude|exclusions` manage the fail-closed site-exclusion list.

## 5. Honest limits

- No automatic or silent cross-host cookie/token/session copy. The only credential path is the
  explicit, approval-gated scoped per-site carryover above (single site + auth subdomains, never
  a full profile dump, encrypted ephemeral envelope, exclusions fail closed, observed verification
  and automatic live hand-off fallback when a site is DBSC-bound, rejects cookies or asks for 2FA).
- No CDP capture of browser-chrome popups, Chrome-native dialogs or OS prompts.
- No automatic discovery of a password manager's UI or extension id; a manager whose menu
  cannot be enumerated stops for a human choice rather than guessing.
- WebAuthn proxying requires explicit opt-in on the remote extension, the optional permission,
  and a connected local client that understands the `core.webauthn.*` relay frames; it is not a
  promise of transparent passkey parity.
