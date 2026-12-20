## Blocked sites

Sites the user blocked are off limits in every way: no tab opens them, `browser.fetch` and site API
calls refuse them, and clicks, redirects or scripts inside a working tab cannot reach them. A call
that touches one fails with `SITE_BLOCKED`: stop, and tell the user if the task needs it. Only the
user changes the list, with `browserkit block|unblock|blocked`. Every refusal says what happened in
plain words: relay that sentence to the user, not the code.

Graft-driven tabs also block common ads and trackers by default using cached standard filter rules
(network blocking, exceptions, cosmetic hiding and local no-op replacements). A blocked request is
counted in session and site telemetry, not reported as a page error. Turn it off with
`--no-ad-block` (or `GRAFT_AD_BLOCK=0`, `graft settings set adBlock=false`, or SDK `adBlock: false`).

A routine webhook must be a public `http(s)` address. Local and private addresses are refused when
the routine is saved and again at every send, after the name is looked up: `localhost`,
`127.0.0.1`, private and link-local ranges, and their mapped or numeric spellings. A redirect is
never followed. To reach something on this machine, run a public relay; do not retry another
spelling.
