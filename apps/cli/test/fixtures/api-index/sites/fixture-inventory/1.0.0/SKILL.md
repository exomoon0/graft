# Fixture Role-Scoped Inventory (`1.0.0`)

Controlled local fixture demonstrating a private role-scoped inventory read with account isolation and login-page trap detection.

> Generated deterministically from `api.json`. Edit `api.json` and re-run
> `python3 -m tools.cli build` rather than editing this file directly.
> Examples are inert text. Bring your own authorized session or token.

## Overview

- **OpenAPI version:** `3.1.1`
- **Base URL:** `http://127.0.0.1:0`
- **Dependencies:** None (plain HTTP with any standard client).

## Operations

### `fixture-inventory.list_warehouse_inventory` — List role-scoped inventory records for an assigned warehouse

Private read requiring a valid bearer session scoped to the requested warehouse. Rejects wrong-account access and exposes an explicit HTTP 200 HTML login-page trap negative control.

- **Endpoint:** `GET /v1/inventory`
- **Effect:** `read` (human-only: `false`, confirmation required: `false`)
- **Account requirement:** `role_scoped`
- **Scopes:** `inventory:read`
- **Pagination:** `none` (max pages: `1`, max rows: `100`, partial indicator: `partial boolean field`)
- **Assurance mode:** `fixture` (recorded `2027-01-02T00:00:00Z`)

**When to use**

Use to inspect inventory counts for a warehouse the caller is explicitly authorized to read.

**Prerequisites**

- Caller-supplied bearer token holding inventory:read scope for the target warehouse.

**Plain HTTP example (inert text, no credentials)**

```text
curl -sS -X GET -H "Authorization: Bearer <your-session-token>" "http://127.0.0.1:0/v1/inventory?warehouse=wh-alpha"
```

**Example inputs**

- `warehouse` (query, required): `"wh-alpha"`

**Account / workspace check**

Verify returned accountId and role match the intended principal before using inventory values.

**Caveats**

- Expired sessions may return HTTP 200 HTML login pages; treat them as auth failures, never zero stock.
- Do not silently switch accounts when receiving 403.

**No-result semantics**

An empty items array with HTTP 200 JSON, verified accountId, and partial=false means no SKUs exist in that warehouse.

**Unsupported cases**

- Stock adjustments, transfers, or cross-tenant reads.

**Safe fallback**

Report auth or scope failure clearly and stop without switching profiles.

**Stop instructions**

Stop immediately on 401, 403, mismatched accountId, or any non-JSON HTML login response.
