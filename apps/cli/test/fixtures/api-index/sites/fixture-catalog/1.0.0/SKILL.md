# Fixture Catalog Search (`1.0.0`)

Controlled local fixture demonstrating a public anonymous product search read.

> Generated deterministically from `api.json`. Edit `api.json` and re-run
> `python3 -m tools.cli build` rather than editing this file directly.
> Examples are inert text. Bring your own authorized session or token.

## Overview

- **OpenAPI version:** `3.1.1`
- **Base URL:** `http://127.0.0.1:0`
- **Dependencies:** None (plain HTTP with any standard client).

## Operations

### `fixture-catalog.search_products` — Search synthetic catalog products by query and optional category

Anonymous public read returning normalized catalog items with integer minor-unit pricing and explicit availability.

- **Endpoint:** `GET /v1/search`
- **Effect:** `read` (human-only: `false`, confirmation required: `false`)
- **Account requirement:** `none`
- **Scopes:** `none`
- **Pagination:** `none` (max pages: `1`, max rows: `50`, partial indicator: `partial boolean field`)
- **Assurance mode:** `fixture` (recorded `2027-01-02T00:00:00Z`)

**When to use**

Use to look up public catalog items by keyword without signing in.

**Prerequisites**

- A reachable fixture server URL matching the declared local origin.

**Plain HTTP example (inert text, no credentials)**

```text
curl -sS -X GET "http://127.0.0.1:0/v1/search?q=lamp&category=lighting"
```

**Example inputs**

- `q` (query, required): `"lamp"`
- `category` (query, optional): `"lighting"`

**Account / workspace check**

No account or session required. Do not attach credentials unnecessarily.

**Caveats**

- Prices are integer minor units (e.g. 2900 = 29.00 USD).
- Controlled fixture only; represents no real merchant.

**No-result semantics**

An empty items array with partial=false means no catalog entry matched.

**Unsupported cases**

- Checkout, cart mutation, or personalized member pricing.

**Safe fallback**

Stop and ask the user if the expected item is absent or partial=true.

**Stop instructions**

Stop immediately on unexpected non-JSON responses, HTML login pages, or 4xx/5xx errors.
