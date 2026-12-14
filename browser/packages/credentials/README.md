# Sign-in credentials on the host

What the browser engine asks the machine for while it signs the agent in, and
how each request is answered. Graft keeps no passwords, one-time-code seeds or
mailbox credentials itself.

## Opt-in local vault CLI bridge

`bu.signIn()` can answer the login request from a password manager's local
command-line tool, read strictly in memory. Off by default: nothing changes
unless the daemon process environment names a CLI, e.g. `GRAFT_VAULT_CLI=op`
or `GRAFT_VAULT_CLI=bw,op` (tried in order). The CLI must already be
installed and unlocked locally; the bridge never signs in, unlocks or prompts.

Per CLI, the read-only commands used (no shell, argv arrays, resolved on PATH
without a shell first):

| CLI        | Unlocked check                          | Read (matched by the tab's real origin)                          |
| ---------- | --------------------------------------- | ---------------------------------------------------------------- |
| `op`       | `op whoami --format json`               | `op item list --categories Login --format json`, then `op item get <id> --format json`; fields with purpose `USERNAME`/`PASSWORD`. |
| `bw`       | `bw status` (status must be `unlocked`) | `bw list items --url <tab url>`; `login.username` / `login.password` / `login.uris`. |
| `pass-cli` | `pass-cli vault list --output json`     | `pass-cli item list --share-id <id> --filter-type login --output json`, then `pass-cli item view --share-id <id> --item-id <id> --output json`; login fields flat or under `content`. |

An item only counts when one of its saved URLs is the tab's host or a parent
of it (the same rule saved site logins use); anything else is refused before
a secret is read. The username/password go only to the engine, which types
them into the page over the DevTools protocol and remembers them for
redaction. They are never written to disk, logged or returned to agent code,
and CLI errors are mapped to generic reasons with the raw output dropped.

Fallback order when the bridge cannot answer (unset, CLI absent, vault
locked, no item for this origin): the engine's existing saved-login path —
the password-manager extension suggestion when that opt-in is on, else the
browser's own saved login — then a human hand-off in the tab. A vault login
the site refuses is never filled twice on the same tab (lockout avoidance);
the repeat attempt stops before typing and asks for a hand finish.
