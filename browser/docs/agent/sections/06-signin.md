## Signing in

If a page shows a sign-in wall, try `await bu.signIn()` before handing off to the user:

```js
await bu.signIn(); // {signedIn, site, provider, account, reason}
await bu.signIn({ account: "me@example.com" });
```

It signs in with the login **Chrome's own password manager** saved for the site
(`provider: "chrome"`). Graft keeps no passwords, one-time-code seeds or mailbox logins of its own.
It finds the form in the page, inside web components (open shadow roots) and inside frames of the
same site, and fills the username, password and the one-time code, across multi-step forms and
past an account chooser (it clicks `account`, or the only one listed). You never see the password
or the code, and there is no approval step: calling it signs in. `reason` says why it stopped:
`NO_SAVED_LOGIN` (Chrome has no login for the site: hand off), `CHOOSE_ACCOUNT` (call again with
`account`), `NEEDS_CODE` (no code arrived), `CAPTCHA`, `SAVED_LOGIN_REJECTED` (the saved login
looks stale: the site refused it; do not retry it, offer a password reset, or hand off),
`SUBMIT_NO_EFFECT` (the form didn't react: look for a captcha or a disabled button, then hand off),
`FOREIGN_FORM` (the form, or the frame it sits in, belongs to another site; nothing was typed), or
`PAGE_SCRIPTS` (a boost or site script runs on the page; hand off). Never write a password, a
one-time code or a verification link into your answer, a file or a message.

**Fast OTP.** A one-time code or a magic link the site just sent is read from the user's own
signed-in webmail tab (Gmail, Outlook or Proton) or, when Google Messages for web is paired, their
phone. Nothing is connected or stored: no IMAP, no OAuth, no mailbox password. Only messages from
the site being signed into are read, payment and transfer codes are skipped, and the code goes
straight into the page. `await bu.fillCode({waitMs})` types a code into any code field and returns
`{filled, from: 'gmail'|'outlook'|'proton'|'messages', reason?}`; `await bu.openVerifyLink()`
opens a mailed link from the site's own domain in the tab (`{opened}`); you never see either.

`bu.signIn({method})` picks a path: `password` (the form), `email-otp` (it types the email, then the
mailed code), `magic-link` (it opens the mailed link), `google` (it clicks the site's Continue with
Google button and answers Google's chooser and consent with the Google account this Chrome profile
is signed into; no password) or `phone-only` (reason `PHONE_ONLY`: hand off with `kind: 'auth'`).
`await bu.signInWithGoogle({account?})` is the same as `bu.signIn({method: 'google'})`.

**Password-manager autofill needs a visible tab.** Third-party managers (Proton Pass,
1Password, Bitwarden) skip background tabs (`visibilityState` `hidden`), even with the vault
unlocked, so they never offer autofill there. For a sign-in that depends on one, pass
`await bu.signIn({ bringToFront: true })`: it shows the tab first and leaves it there,
returning `previousVisibilityState` when read. `page.bringToFront({ bringToFront: true })`
is the same opt-in alone. It is the one sanctioned sign-in focus-steal: without it, a plain
`page.bringToFront()` is held back in background mode, sign-in never activates its tab or
window on the normal path, and reads, opens, detections, watchers and follows never front a
tab. Hand-offs are notification-first by default (`handoffMode=notify`): the Graft icon shows
the pending count, the popup lists safe origin, agent/task and plain reason with Open tab /
Resume / Dismiss, and an optional privacy-safe desktop notification fires when the tab is out
of sight. Only `handoffMode=focus` opts in to fronting a hand-off tab; `handoffMode=quiet`
returns a structured blocker for unattended runs without interrupting anyone. Even visible, a manager
menu can block Graft's attach; then Graft cannot click it: use Chrome's saved logins, or
click the suggestion yourself.
`GOOGLE_SIGN_IN_NEEDED` means this profile is not signed into Google: hand off. A one-touch check
(Cloudflare Turnstile or a reCAPTCHA checkbox) holding the form back gets exactly one human-like
click inside `bu.signIn()` and one more submit (`check: 'passed'|'waiting'|'puzzle'` says how it
went); a puzzle or hCaptcha is never clicked and comes back as `CAPTCHA`, so hand off.

A page that holds a password you did not type (Chrome's autofill or the user's) still takes
navigation, reads and clicks. After a failed `bu.signIn()` the same `page` keeps working, and the
email stays in its field (only the password is cleared). The password value is hidden from you.
`page.reload()` clears it.

A new account: `await bu.newPassword()` types a strong password made inside the engine into the
form's empty password fields (the confirm field too) and returns `{filled, site}`. Chrome's own save
prompt keeps it, and the submitting click's `[ok]` line says whether the user clicked Save. That
line is the answer: never log out, reopen the form or look for the login elsewhere to check it. If
the user did not confirm Chrome's prompt, say in your answer that the login may not be saved.

With several sign-in methods on screen, the named, saved-preference or owner-picked one settles it:
list them all, never pick by a password-first order, and never switch method after a code was sent
(that can spend or void it).

Do it yourself first, every time: sign-in with `bu.signIn()`, codes with `bu.fillCode()`, banners
and pop-ups with `page.overlays.dismiss()`, a checkbox check with one click like a person. Hand
back with `bu.handoff("...")` only for what is left: a code that never arrived, a passkey or
approval on the user's device, a payment confirmation, a check that is still there after your
try, or a choice that is theirs. Before a click that opens a passkey or 2FA prompt the page
blocks on, start it first with `{start: true}` (help('signin')). In a routine or anything that must
not block, `bu.handoff(message, {wait: false})` registers it and returns `{waiting: true, requestId, url}` at once (the request id matches the daemon HumanRequest and `url` is its `/remote-view/requests/<id>` link): it shows on the user's "Waiting on you" list (`graft attention`, the side panel), a routine's webhook gets one `handoff.requested` ping, and it clears by itself when the user finishes it.

A bot wall or captcha (Cloudflare, DataDome, reCAPTCHA, hCaptcha and the like) logs a
`[warn] challenge:` line when the page opens. Try passing it yourself first (up to 3 tries): click
a checkbox with `page.clickAt`, hold a press-and-hold check with `page.hold(target, {ms})` or
`page.holdAt(x, y, {ms})`, or inspect a puzzle with `page.widgetShot({selector?})` or
`page.screenshot()` and solve it with clicks, drags, or typing — and also try refreshing for an
easier puzzle, switching to an audio/accessibility challenge, or taking an alternate route (such as
Google sign-in) if the page offers one. Only if it still does not clear, call
`await bu.handoff("Please finish the check", {wait: true})`, which returns once the page is clear.
"Just a moment" / "Checking your browser" pages clear by themselves: wait, never click or reload.
For structured local help, `captcha.inspect(bounds?)` reports stages
(`checkbox`, `turnstile`, `managed-challenge`, `slider`, `image-grid`), bounds and a cropped
`imagePath`; `captcha.solve({timeoutMs?, maxStages?})` locally handles simple checkbox,
Turnstile and slider stages with human-shaped motion, clamps `maxStages` to 1..3, never repeats
a rejected stage and returns `handoffRequired: true` when a person is needed. Never use a
third-party solving service.

Never read or copy raw cookies to move a session; use the page or siteMapper. Choosing between `carryover` and `handoff`:
- **Local signed-in paired Chrome available:** use scoped `carryover` first (via `await browser.handoff({kind: "auth", site, account})` and the card's human click, or `graft remote carryover` when authorized).
- **Fresh sign-in, 2FA, DBSC, or CAPTCHA:** use `handoff` (`browser.handoff({kind: "auth", site, account})` manual viewer or `bu.handoff()`).
- **Remote datacenter Cloudflare/anti-bot loop inside `handoff`:** sign in locally in your paired Chrome first, then run scoped `carryover` to the remote profile.
`help('gated')`.

A code, password or PIN the user types into a `{kind: "auth"}` hand-off comes back as an opaque
`graft-protected:` handle, never the value: pass it to `page.locator(selector).fill(handle)` on the same site
(add `{field}` to the hand-off to bind it to one field). It fills once, and never on another site or
field. `NEEDS_CODE` names `challengeMethod` when the user picked one here before; pass
`bu.signIn({challenge: "email"})` (`sms`, `email`, `authenticator`, `passkey`) to remember a new
choice. A sign-in wall that appears mid-run: `await ensureSignedIn(async () => /* signed in? */)`,
never between `enteringCommit(name)` and its read-back (call `readBackDone()` once you verified).
