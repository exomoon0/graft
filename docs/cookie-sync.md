# Scoped cookie sync

`graft cookies browsers`, `graft cookies profiles <browser>` and
`graft cookies sync <browser> --source-profile <name> --domain <host> [--domain ...] --to <target-profile>`
are host-only local commands. They are not part of the MCP/LLM tool surface and never route
through a remote daemon.

- `browsers` lists local Chrome-family user-data directories that contain Chrome profiles.
- `profiles <browser>` lists that browser's profiles (`Default`, `Profile 1`, ...) with display
  names and whether a cookie database is present.
- `sync` copies cookies in the requested domain scopes from a local Chrome profile into an
  existing, stopped Graft-managed profile (`graft browsers create <name>`).

## Security properties

- The source Chrome cookie database is never opened in place or locked. The database file and
  any WAL/journal sidecar are copied into a private temporary snapshot, and only the snapshot is
  read. The temporary directory is removed afterward. The source profile stays read-only.
- Cookie values (`value` and `encrypted_value`) are copied as opaque SQLite values and are never
  printed, logged, or returned in command or SDK reports. Reports contain counts, domain names
  and profile paths only.
- `HttpOnly`, `Secure`, `SameSite`, expiry, path, host/partition keys and every other shared
  Chrome cookie column are preserved exactly.
- The target must be an existing Graft-managed profile and must not be running. The write is one
  SQLite transaction under the profile lifecycle lock.
- Domain scopes are concrete hosts (wildcards are refused). A requested domain covers that host,
  its subdomains, and parent-domain cookies that apply to it. Existing destination cookies with
  the same host, name, path and partition are replaced; unrelated cookies stay.

## Examples

```sh
graft cookies browsers
graft cookies profiles chrome
graft cookies sync chrome --source-profile Default --domain example.com --to eval
graft cookies sync chrome --source-profile "Profile 1" --domain app.example.com --domain api.example.com --to eval --json
```

`graft space seed <space> --from-browser <browser> --source-profile <name> --domain <host> [--domain ...]` is a thin CLI-only wrapper over `sync` for an isolated Space's managed profile (`space-<space>`); it is host-only, never an MCP tool, and never prints values.

The same host-only operations are available from the Node SDK: `discoverChromeBrowsers`,
`listChromeProfiles`, `resolveChromeProfile`, `syncChromeCookies`, and the domain helpers
`normalizeCookieDomain`, `cookieHostMatches`, and `expandCookieDomains`.
