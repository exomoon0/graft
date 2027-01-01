# Fixture Paginated Feed (`1.0.0`)

Controlled local fixture demonstrating cursor pagination, duplicate deduplication across page boundaries, and explicit partial-result signaling.

> Generated deterministically from `api.json`. Edit `api.json` and re-run
> `python3 -m tools.cli build` rather than editing this file directly.
> Examples are inert text. Bring your own authorized session or token.

## Overview

- **OpenAPI version:** `3.1.1`
- **Base URL:** `http://127.0.0.1:0`
- **Dependencies:** None (plain HTTP with any standard client).

## Operations

### `fixture-feed.list_feed_entries` — Read a cursor-paginated topic feed with stable entry IDs

Public read returning ordered feed entries, nextCursor continuation, and a partial boolean indicating incomplete upstream retrieval.

- **Endpoint:** `GET /v1/feed`
- **Effect:** `read` (human-only: `false`, confirmation required: `false`)
- **Account requirement:** `none`
- **Scopes:** `none`
- **Pagination:** `cursor` (max pages: `5`, max rows: `100`, partial indicator: `partial boolean field`)
- **Assurance mode:** `fixture` (recorded `2027-01-02T00:00:00Z`)

**When to use**

Use to traverse a topic feed across multiple pages while deduplicating repeated IDs.

**Prerequisites**

- A reachable fixture server URL matching the declared local origin.

**Plain HTTP example (inert text, no credentials)**

```text
curl -sS -X GET "http://127.0.0.1:0/v1/feed?topic=releases&cursor=p2&simulate_partial=0"
```

**Example inputs**

- `topic` (query, required): `"releases"`
- `cursor` (query, optional): `"p2"`
- `simulate_partial` (query, optional): `"0"`

**Account / workspace check**

No account or session required.

**Caveats**

- Page boundaries may repeat an entryId; deduplicate before counting.
- Never treat partial=true or a missing page as the complete feed or as deletions.

**No-result semantics**

An empty items array with nextCursor=null and partial=false means the topic has no entries.

**Unsupported cases**

- Posting, replying, or deleting entries.

**Safe fallback**

Mark output as partial whenever partial=true or pagination stops early.

**Stop instructions**

Stop on cursor loops, non-JSON responses, or reaching maxPages.
