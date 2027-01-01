# Chrome Web Store listing: Graft

Paste each section into the matching field of the Chrome Web Store developer dashboard. The
permission list below is checked against `store/permissions.json` in CI, so it always matches
what the extension asks for. Upload the zip made by `node scripts/store/package-cws.mjs`.

## Name

Graft

## Summary

Browser control in your own Chrome for your coding agent: your tabs, your logins, every step visible.

## Category

Developer Tools

## Description

Graft gives the coding agent you already use a browser in your own Chrome: your tabs, your
logins, your sites. You talk to your agent as usual; it drives Chrome through Graft, and a subtle
cursor shows every click, scroll and keystroke as it happens. A tab that needs you pauses for a
hand-off you approve from the approvals inbox.

What Graft can do:

- Control the browser: open and arrange tabs, read pages, fill forms, click, type, upload and
  download files, and take screenshots.
- Site APIs: learn how a site loads its data, then fetch that data directly next time, so
  repeat tasks are fast and reliable.
- Boosts and site scripts: small scripts that add a feature or fix to a site you use. They come
  with Graft, or you or your own local coding agent write them; they are stored on your computer
  and run only after you turn them on (and turn on Allow User Scripts in Chrome).
- Cursor and hand-off only: watch the cursor do the work; the toolbar popup is just the compact list of hand-offs waiting on you, with no extra floating UI.
- You stay in control: Graft has no account or model of its own — your agent brings both. Graft
  runs on your computer, has no server and no tracking, and asks before using extra permissions.

Graft needs Chrome 138+ and its free companion program on your computer. Setup steps:
https://github.com/exomoon0/graft

## Single purpose

Graft lets the user's coding agent carry out tasks in their own Chrome browser with their own
logins, with every step visible and under their control.

## Permission justifications

### `nativeMessaging`

Graft's extension talks to the Graft program on the user's own computer, which drives the
browser for the user's agent. Every task goes through this local link (plus a local
loopback WebSocket to the same program). Nothing goes to a Graft server; there is none.

### `storage`

Saves settings, link state and the state of running tasks on the user's computer, so they survive
a browser restart.

### `tabs`

Opens, reads, moves and closes the tabs a task works in.

### `debugger`

This is how Graft acts on a page the way a person would: real mouse and keyboard input,
screenshots, waiting for pages to finish loading, and seeing which network requests a click
caused. It is attached only to tabs a task is using, and Chrome shows its standard banner while
it is attached. Page expressions the user's local agent asks for are evaluated by Chrome through
this API; the code comes from the user's own agent, never from a remote server.

### `notifications`

Tells the user when a task needs their help, such as a sign-in.

### `userScripts`

Runs Boosts and site scripts: small scripts that change a site the way the user wants. They run
only after the user turns them on and enables Chrome's Allow User Scripts switch (Chrome 138+).
They ship inside the extension or are written by the user or the user's own local coding agent
and stored on the user's computer. Graft never downloads and runs code from a remote server. If
the switch is off, Graft shows a clear message and a link to its setup page instead of failing
silently.

### `scripting`

Draws the Graft cursor and highlights on the page, and reads page text for the task the user
asked for.

### `webNavigation`

Waits for a page to finish loading or to fail, so the next step acts on the right page.

### `downloads`

Saves files a task downloads and lists recent downloads when the user asks for them.

### `offscreen`

A hidden extension page used for three things: recording a tab the user asks to record, putting
text on the clipboard for a paste, and reading HTML with Chrome's own parser. It runs no remote
code.

### `tabGroups`

Puts a task's tabs in the shared Graft tab group, so the user can see which tabs it is using.

### `alarms`

Keeps scheduled tasks and the local link to the Graft program running when Chrome pauses the
extension's background worker.

### `cookies`

Lets a task use the user's existing sign-ins on a site, for example to call that site's own data
API, and saves or restores a site session when the user asks.

### `declarativeNetRequest`

Blocks sites or requests the user does not want a task to reach, and adds the headers a site's
own data API needs.

### `clipboardWrite`

Puts text on the clipboard for a paste step, for editors that only accept pasted text.

### `tabCapture`

Optional. Requested only when the user clicks Grant on the extension's setup page. Records a tab when the user asks for a recording.

### `history`

Optional. Requested only when the user clicks Grant on the extension's setup page. Searches the user's browsing history when they ask, for
example "find the article I read yesterday".

### `bookmarks`

Optional. Requested only when the user clicks Grant on the extension's setup page. Finds, adds or tidies bookmarks when the user asks.

### `topSites`

Optional. Requested only when the user clicks Grant on the extension's setup page. Lists the user's most visited sites (the new-tab page tiles)
when they ask which sites they use most.

### `contentSettings`

Optional. Requested only when the user clicks Grant on the extension's setup page. Allows or blocks a site's camera, location or notification
prompts during a task the user started.

### `privacy`

Optional. Requested only when the user clicks Grant on the extension's setup page. Turns Chrome's password-saving prompt on or off when the user
chooses Graft's own password vault.

### `clipboardRead`

Optional. Requested only when the user clicks Grant on the extension's setup page. Saves the user's clipboard before a paste step and puts it back
afterwards, so the user's own clipboard is not lost.

### `webAuthenticationProxy`

Optional, off unless the user turns it on. Lets the user's own local Graft client answer a remote
site's passkey or security-key sign-in request through Chrome's WebAuthn proxy protocol. Graft
never reads or stores credentials from this API.

### `http://*/*`

The user can ask Graft to work on any site, so Graft needs access to whichever site the task is
on. It acts only on tabs a task is using.

### `https://*/*`

Same reason as above, for secure sites: the user decides which sites a task visits.

## Content scripts

There are none declared in the manifest. The worker injects the notification relay and the
Graft cursor into pages through `scripting`/`userScripts`; the relay only observes web
notifications the user opted into sharing and reports them locally.

## Remote code

Remote code: No. Graft downloads and runs no remote JavaScript or WebAssembly. Code comes from
three local sources only: the extension package; scripts (`browser_code`, site scripts, Boosts)
written by the user or by the user's own coding agent on their computer and stored locally; and
page expressions Chrome evaluates through `debugger` for a task. Stored scripts run through
`chrome.userScripts` only after the user turns them on.

## Reviewer test instructions

1. Install the extension; open its setup page (`setup.html`, linked from the toolbar flow and
   from any PERMISSION_NEEDED message). Click Grant on one optional permission and Remove to see
   granted / denied / revoked states. Prompts appear only after these clicks.
2. The extension needs the free local companion program to drive Chrome; without it the popup
   shows it is not connected. Chrome shows its standard debugger banner while a task is attached.
3. For Boosts/site scripts, turn on Allow User Scripts in chrome://extensions → Graft → Details.
   Without it Graft explains this on the setup page.

## Data usage

What user data does Graft collect? Tick the following, because Graft handles them on the user's
computer to carry out tasks:

- [x] Personally identifiable information (pages may show the user's name or email)
- [x] Health information (pages the user points a task at may contain it)
- [x] Financial and payment information (pages the user points a task at may contain it)
- [x] Authentication information (existing site sign-ins and cookies, used locally and in
      extension `fetch()` calls to the site the task names)
- [x] Personal communications (when the user asks for work in email or chat sites)
- [x] Location (pages the user points a task at may contain it)
- [x] Web history (open tabs and, if allowed, history search)
- [x] User activity (clicks and typing that Graft performs for the user)
- [x] Website content (page text and screenshots read for the task)

Certify all three statements:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases.
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single
      purpose.
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes.

Limited Use: the use of information received from Chrome APIs adheres to the Chrome Web Store
User Data Policy, including the Limited Use requirements.

Note for the "approved use cases" field: Graft has no server and sends nothing to its authors.
Page content goes only to the user's own agent (and its model provider, as the user configured
that agent) to carry out the task they asked for. The Graft program's optional webhooks,
hand-off notifications and remote tunnels or pairing are off by default and send only to
destinations the user configures.

## Privacy policy URL

Use the public link to `store/privacy-policy.md` on the default branch:
https://github.com/exomoon0/graft/blob/main/store/privacy-policy.md
