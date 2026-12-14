## Forms and overlays

Clear cookie banners and pop-ups first: `page.overlays.dismiss()`. A wall that asks for age,
agreement to rules, a region or "click to enter" is a gate: `await page.enterSite()` finds it,
clicks the affirmative control (never a sign-in, paid or leave button) and returns
`{gate, clicked}`. What was clicked is written to the site's pack, so the next session starts
knowing; on a clean page it returns `{gate: "none", clicked: null}`.

Use the site's own search, filters and sort (or its filter URL once seen). Autocomplete fields:
type, wait for the suggestion list, then click the matching option; read each field's value back
before the next.

First read the form itself: `await page.form()` returns every visible, enabled form as typed
fields — `{selector, id, name, action, method, fields: [{name, label, labelSource, type,
currentValue, options, checked, required, placeholder, group}], submit: {text, type, disabled}}`
— with any fields outside a `<form>` grouped in one entry (`selector: null`). Labels come from
`aria-labelledby`, then `aria-label`, then an associated or wrapping `<label>`, then placeholder,
title and name; open shadow roots are included, hidden and disabled forms and fields are not
(`{hidden: true, disabled: true}` lists them flagged). A whole form is then one call:
`await page.fillForm({Email: 'a@b.c', Country: 'India', 'I agree': true},
{submit: 'Continue', expect: 'Thank you'})`. Each key matches a field by name first, then by
normalized label or placeholder (case, spacing and `_`/`-` ignored; a radio group takes an
option's value or label, so `plan: 'pro'` picks that radio). A key matching several fields fails
`FORM_FIELD_AMBIGUOUS` before anything is filled — use a name or a more specific label, or
`{exact: true}`. The field picks fill, select or check (an autocomplete is typed into, then its
matching option clicked), and each field is scrolled into view before it is filled. `submit` is a
button name, or `true` for the form's own submit control from `page.form()` (a disabled one fails
`FORM_SUBMIT_DISABLED`). That click runs a ladder: if it changes nothing — same URL, same DOM
fingerprint and no new request within 1.5 s — the control's centre gets one coordinate pointer
click, and if that also changes nothing the call fails `FORM_SUBMIT_NO_RESPONSE` instead of
claiming success; a submit that already worked is never sent twice. A form that
scores typing speed (a strict anti-bot wall): `page.fill(field, value, {pace: 'human'})` types real
keystrokes at about 130 words a minute, with natural pauses at spaces and punctuation. `page.controls.inspect()` gives every field's state; `page.batch(steps)` mixes
any steps in one call (`help("forms")`). Fields about the
user: `await bu.fillProfile()` fills them from their form profile without you seeing the values;
for each field it reports `missing`, ask the user, then offer to keep the answer and on yes
`bu.profile.save({field: value})` (`help("profile")`). Signing in "with my saved details" is
`bu.signIn()`, not `fillProfile`. Either returns `reason: "FOREIGN_FORM"` when the login form sends
to another site: nothing was filled; tell the user you will not sign in there and end the turn. A
code sent by email or text: `await bu.fillCode()`; when the user named an inbox page or one is
open, read the code or link there yourself in its own tab (`{newTab: true}`), re-reading until the
mail arrives. Ask only for what no page or profile holds, as your final answer (what is done, what
is missing), not by waiting in `bu.handoff` or `ask_user`. `ELEMENT_OBSCURED` names what
covers the control (a covering dialog lists its fields): act inside that dialog or close it. If something seems missing, scroll, search
the page or try another URL before concluding it is not there. Never repeat a failing action more
than twice; change strategy.
