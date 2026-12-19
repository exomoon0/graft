# Developer utilities

Five clean, browser-free utilities live in `@graft/utilities` and are re-exported by the
`@exomoon0/graft` SDK. They need neither the running daemon nor Chrome: everything is local
SQLite, HTTP, or JSON, and nothing touches proxy, stealth, or anti-detect state.

Run `graft <command> --help` for the arguments and flags of one command.

## HTTP response cache

A SQLite-backed HTTP response cache with fresh TTLs, ETag / Last-Modified revalidation, `Vary`
variants, stale-while-revalidate, bounded entry and byte eviction, and corruption recovery. A
corrupt database file is quarantined beside the original path and a fresh cache is opened.

```sh
graft cache stats [--path <file>] [--json]
graft cache entries [--url <url>] [--limit <n>] [--path <file>] [--json]
graft cache cleanup [--path <file>] [--json]
graft cache clear [--path <file>] [--json]
graft cache fetch <url> [--path <file>] [--method <method>] [--header 'Name: Value'] [--ttl-ms <ms>] [--json]
```

Library exports: `HttpCache`, `createHttpCache`, `fetchCached`, `defaultHttpCachePath`.
Default file: `<data dir>/utilities/http-cache.sqlite` (override with `GRAFT_HTTP_CACHE_DB`).

## Lease queue

A crash-safe SQLite job queue with atomic claim, expiring leases, heartbeat extension,
reclaim of expired leases, exponential retry backoff, dead-lettering, requeue, and idempotent
dedupe keys while a job is queued or running.

```sh
graft queue enqueue <type> [--payload '<json>'] [--dedupe-key <key>] [--priority <n>] [--delay-ms <n>] [--max-attempts <n>] [--path <db>] [--json]
graft queue claim --worker <id> [--lease-ms <ms>] [--types a,b] [--path <db>] [--json]
graft queue heartbeat <jobId> --worker <id> [--extend-ms <ms>] [--path <db>] [--json]
graft queue complete <jobId> --worker <id> [--result '<json>'] [--path <db>] [--json]
graft queue fail <jobId> --worker <id> [--error <message>] [--retry-delay-ms <ms>] [--path <db>] [--json]
graft queue reclaim [--path <db>] [--json]
graft queue requeue <jobId> [--path <db>] [--json]
graft queue list [--state queued|running|completed|dead_letter] [--type <type>] [--limit <n>] [--path <db>] [--json]
graft queue stats [--path <db>] [--json]
graft queue purge --older-than-ms <ms> [--path <db>] [--json]
```

Library exports: `LeaseQueue`, `defaultLeaseQueuePath`. Default file:
`<data dir>/utilities/lease-queue.sqlite` (override with `GRAFT_LEASE_QUEUE_DB`).

## Fast poller

An HTTP/2 diff poller that normalises JSON rows, HTML tables, and plain text; sends conditional
requests (`If-None-Match` / `If-Modified-Since`) after the first response; treats `304` as
unchanged; honours `Retry-After`; backs off exponentially on network and 5xx failures; and
offers `onNewItems`, `onPoll`, and `onError` hooks plus an optional loopback webhook.

```sh
graft poll <url> [--count <n>] [--interval-ms <ms>] [--header 'Name: Value'] [--cookie 'name=value'] [--webhook <url>] [--jitter-ms <ms>] [--json]
```

Library exports: `FastPoller`, `Http2Transport`, `snapshotFromResponse`, `diffSnapshots`,
`clampInterval`, `parseRetryAfter`, `cookieHeader`.

## Bundle diff radar

A frontend change detector that captures a page's asset manifest, hashes same-host scripts and
styles, extracts quoted API routes, GraphQL operation names, and feature-flag tokens, then diffs
day-over-day snapshots stored as JSON under `<root>/snapshots/<host>/<date>.json`. Only explicit
fetches are made; nothing is executed.

```sh
graft bundle-diff capture <url> [--root <dir>] [--header 'Name: Value'] [--json]
graft bundle-diff history <url> [--root <dir>] [--json]
```

Library exports: `BundleDiffRadar`, `captureBundleSnapshot`, `diffBundleSnapshots`,
`extractAssetManifest`, `extractApiRoutes`, `extractGraphqlOperations`, `extractFlags`,
`defaultBundleRadarRoot`. Default root: `<data dir>/utilities/bundle-diff-radar` (override with
`GRAFT_BUNDLE_RADAR_DIR`).

## X-ray inspector

A read-only DevTools X-ray inspector for JSON responses already received. Rules are display-only:
config files carrying rewrite, removal, blur, or bypass options are refused. `XrayInspector`
attaches to a minimal CDP source (`Network.enable` + `Network.responseReceived`), reads bodies
that Chrome already fetched, extracts configured paths, and can paint an isolated Shadow DOM
overlay. `extract` and `export` work on JSON bodies and records with no browser at all.

```sh
graft xray check <config.yaml> [--json]
graft xray extract <config.yaml> --url <url> --body <file> [--format json|ndjson|csv]
graft xray export <records.json> [--format json|ndjson|csv]
```

Library exports: `XrayInspector`, `parseXrayConfig`, `loadXrayConfig`, `loadXrayEnrichment`,
`loadXrayConfigEnrichment`, `normaliseEnrichment`, `readPath`, `compileUrlPattern`,
`matchUrlPattern`, `isValidUrlPattern`, `urlPatternSource`, `extractXrayRecords`,
`buildOverlayModel`, `buildOverlayScript`, `applyXrayOverlay`, `removeXrayOverlay`,
`exportXrayRecords`, `XrayConfigError`, `XraySelectorError`.

## SDK usage

```js
import {
  HttpCache,
  LeaseQueue,
  FastPoller,
  BundleDiffRadar,
  XrayInspector,
  parseXrayConfig,
  exportXrayRecords,
} from "@exomoon0/graft";
```
