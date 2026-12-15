import type { JsonSchema, Operation, Param, SiteModel } from "../types.js";
import { inputParams } from "../params.js";
import { itemsSchema } from "../runtime/model-helpers.js";
import { pascal } from "./client.js";
import { provenWrite } from "./client-standalone.js";

// A zero-dependency Python 3 client for one mapped site: stdlib urllib.request against
// `graft auth-proxy` (the user's signed-in Chrome), dataclasses-free TypedDicts for params and
// responses, and NOT_PROVEN for writes the page has not yet proven. No secret is ever embedded:
// the proxy URL and token come from arguments or the GRAFT_AUTH_PROXY_URL / GRAFT_TOKEN
// environment variables. Regenerate with `graft compile <site> --lang py`.

export interface PythonClient {
  /** The client: `<site>.py`. */
  source: string;
  /** The first read operation, for the one runnable next line. */
  firstRead?: string;
}

const PY_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
  "True",
  "False",
  "None",
]);

export function snakeName(name: string): string {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const base = snake || "value";
  return PY_KEYWORDS.has(base) || /^\d/.test(base) ? `${base}_` : base;
}

function literalOf(value: unknown): string {
  return value === null ? "None" : JSON.stringify(value);
}

function typeList(schema: JsonSchema): string[] {
  if (Array.isArray(schema.type)) return schema.type as string[];
  return schema.type ? [schema.type as string] : [];
}

/**
 * A union as a runtime-evaluated expression that also imports on Python 3.9: `Union[...]`
 * (and `Optional[...]` for the one-member-plus-None shape). PEP 604 `A | B` at module level
 * is evaluated by the interpreter and raises TypeError before 3.10 — `from __future__ import
 * annotations` only defers annotations, never assignments like `Foo = dict[...] | list[...]`.
 */
export function unionOf(parts: string[]): string {
  const unique = [...new Set(parts)];
  if (unique.length === 1) return unique[0] as string;
  if (unique.length === 2 && unique.includes("None")) {
    const other = unique.find((part) => part !== "None") as string;
    return `Optional[${other}]`;
  }
  return `Union[${unique.join(", ")}]`;
}

/** `Optional[T]` for a parameter defaulting to None (already-optional types pass through). */
export function optionalOf(type: string): string {
  if (type === "None") return "None";
  if (type.startsWith("Optional[")) return type;
  return `Optional[${type}]`;
}

function namedPyType(schema: JsonSchema, depth: number): string | undefined {
  if (typeof schema.$ref === "string") return pascal(schema.$ref.split("/").pop() ?? "Unknown");
  if ("const" in schema) return `Literal[${literalOf(schema.const)}]`;
  if (Array.isArray(schema.enum) && schema.enum.length)
    return `Literal[${schema.enum.map(literalOf).join(", ")}]`;
  const union = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined;
  if (union?.length) return unionOf(union.map((item) => pyType(item, depth + 1)));
  const allOf = schema.allOf as JsonSchema[] | undefined;
  if (Array.isArray(allOf) && allOf.length === 1) return pyType(allOf[0] as JsonSchema, depth + 1);
  return undefined;
}

function singleType(type: string, schema: JsonSchema, depth: number): string {
  if (type === "string") return "str";
  if (type === "integer") return "int";
  if (type === "number") return "float";
  if (type === "boolean") return "bool";
  if (type === "null") return "None";
  if (type === "array") return `List[${pyType(schema.items as JsonSchema | undefined, depth + 1)}]`;
  if (type === "object") {
    const additional = schema.additionalProperties as JsonSchema | undefined;
    if (additional && typeof additional === "object")
      return `Dict[str, ${pyType(additional, depth + 1)}]`;
    return "Dict[str, Any]";
  }
  return "Any";
}

export function pyType(schema: JsonSchema | undefined, depth = 0): string {
  if (!schema || depth > 10) return "Any";
  const named = namedPyType(schema, depth);
  if (named) return named;
  const types = typeList(schema);
  if (!types.length) return "Any";
  return unionOf(types.map((type) => singleType(type, schema, depth)));
}

function isWrite(operation: Operation): boolean {
  return (
    operation.role !== "read" || (operation.effect !== undefined && operation.effect !== "read")
  );
}

/** The field's literal JSON key, unwrapping the quoted form `schemaFields` may leave behind. */
function rawFieldKey(key: string): string {
  if (!key.startsWith('"')) return key;
  try {
    const parsed: unknown = JSON.parse(key);
    return typeof parsed === "string" ? parsed : key;
  } catch {
    return key;
  }
}

function isPyIdentifier(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !PY_KEYWORDS.has(key);
}

function typedDictFor(
  name: string,
  fields: { key: string; type: string; required: boolean }[],
): string[] {
  if (!fields.length) return [`${name} = Dict[str, Any]`, ""];
  const normalized = fields.map((f) => ({ ...f, raw: rawFieldKey(f.key) }));
  // A class-body annotation must be a bare identifier: `"x-super-properties": str` inside a
  // class is a SyntaxError (discord.com shipped one). Whenever ANY field is not a plain
  // identifier, use the functional TypedDict form, which takes literal string keys.
  if (normalized.some((f) => !isPyIdentifier(f.raw))) {
    const entries = normalized.map((f) => `    ${JSON.stringify(f.raw)}: ${f.type},`);
    return [`${name} = TypedDict(${JSON.stringify(name)}, {`, ...entries, "}, total=False)", ""];
  }
  return [
    `class ${name}(TypedDict, total=False):`,
    ...normalized.map((f) => `    ${f.raw}: ${f.type}`),
    "",
  ];
}

function schemaFields(
  schema: JsonSchema | undefined,
  depth: number,
): { key: string; type: string; required: boolean }[] {
  if (!schema || typeof schema !== "object") return [];
  if (typeof schema.$ref === "string") return [];
  const properties = schema.properties as Record<string, JsonSchema> | undefined;
  if (!properties) return [];
  const required = new Set((schema.required as string[] | undefined) ?? []);
  return Object.entries(properties).map(([key, value]) => ({
    key: snakeName(key) === key ? key : JSON.stringify(key),
    type: pyType(value, depth),
    required: required.has(key),
  }));
}

function dictFieldKey(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !PY_KEYWORDS.has(key) ? key : JSON.stringify(key);
}

function responseSchema(operation: Operation): JsonSchema | undefined {
  const ok = Object.entries(operation.responses).find(([status]) => status.startsWith("2"))?.[1];
  return ok?.schema;
}

interface MethodParam {
  param: Param;
  arg: string;
}

function methodParams(operation: Operation): MethodParam[] {
  const seen = new Map<string, number>();
  return inputParams(operation)
    .filter((param) => param.in !== "cookie")
    .map((param) => {
      const base = snakeName(param.name);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { param, arg: count === 1 ? base : `${base}_${count}` };
    });
}

function signature(operation: Operation, params: MethodParam[]): string[] {
  const args: string[] = ["self"];
  for (const { param, arg } of params)
    args.push(
      param.in === "path"
        ? `${arg}: ${pyType(param.schema)}`
        : `${arg}: ${optionalOf(pyType(param.schema))} = None`,
    );
  if (operation.requestBody) args.push(`body: Optional[${pascal(operation.id)}Body] = None`);
  return args;
}

function methodBody(operation: Operation, params: MethodParam[]): string[] {
  const lines: string[] = [];
  const call: string[] = [
    JSON.stringify(operation.id),
    JSON.stringify(operation.method),
    JSON.stringify(operation.path),
  ];
  const byKind = (kind: string) => params.filter(({ param }) => param.in === kind);
  if (byKind("path").length)
    call.push(
      `path={${byKind("path")
        .map(({ param, arg }) => `"${param.name}": ${arg}`)
        .join(", ")}}`,
    );
  for (const kind of ["query", "header"] as const) {
    const list = byKind(kind);
    if (!list.length) continue;
    lines.push(
      `        ${kind === "query" ? "query" : "headers"}: Dict[str, Any] = {` +
        list.map(({ param, arg }) => `"${param.name}": ${arg}`).join(", ") +
        "}",
    );
    call.push(kind === "query" ? "query=query" : "headers=headers");
  }
  if (operation.requestBody) call.push("json_body=body");
  lines.push(`        return self._request(${call.join(", ")})`);
  return lines;
}

function methodLines(model: SiteModel, operation: Operation): string[] {
  const params = methodParams(operation);
  const base = pascal(operation.id);
  const guard = isWrite(operation) && !provenWrite(operation) ? " Throws NOT_PROVEN." : "";
  const lines = [
    `    def ${snakeName(operation.id)}(${signature(operation, params).join(", ")}) -> ${base}Response:`,
    `        """${operation.method} ${operation.path} (${isWrite(operation) ? "write" : "read"}).${guard}"""`,
    ...methodBody(operation, params),
    "",
  ];
  if (operation.pagination) {
    const item = itemsSchema(model, operation);
    const pageArgs = signature(operation, params).join(", ");
    const keys = [...params.map(({ arg }) => arg), ...(operation.requestBody ? ["body"] : [])];
    lines.push(
      `    def paginate_${snakeName(operation.id)}(${pageArgs}) -> Iterator[${item ? pyType(item) : "Any"}]:`,
      `        """Yield every item of ${operation.method} ${operation.path}, page by page."""`,
      `        values: Dict[str, Any] = {${keys.map((key) => `"${key}": ${key}`).join(", ")}}`,
      `        yield from self._pages(${JSON.stringify(operation.id)}, lambda page: self.${snakeName(operation.id)}(**page), values)`,
      "",
    );
  }
  return lines;
}

const PAGING_HELPERS = [
  "def _snake(text: str) -> str:",
  "    out: List[str] = []",
  "    for index, char in enumerate(text):",
  "        if char.isupper() and index and (text[index - 1].islower() or text[index - 1].isdigit()):",
  "            out.append('_')",
  "        out.append(char.lower() if char.isalnum() or char == '_' else '_')",
  "    return ''.join(out).strip('_') or 'value'",
  "",
  "def _pointer(value: Any, path: Optional[str]) -> Any:",
  "    if not path:",
  "        return None",
  "    at = value",
  "    for raw in path.split('/')[1:]:",
  "        key = raw.replace('~1', '/').replace('~0', '~')",
  "        if not isinstance(at, dict):",
  "            return None",
  "        at = at.get(key)",
  "    return at",
  "",
  "def _first_array(value: Any) -> List[Any]:",
  "    if isinstance(value, list):",
  "        return value",
  "    if isinstance(value, dict):",
  "        for item in value.values():",
  "            if isinstance(item, list):",
  "                return item",
  "    return []",
  "",
  "def _arg_key(target: str) -> str:",
  "    tail = target.split(':')[-1].lstrip('/')",
  "    return _snake(tail.split('/')[0])",
  "",
  "def _set_param(params: Dict[str, Any], target: str, value: Any) -> Dict[str, Any]:",
  "    nxt = dict(params)",
  "    where, sep, name = target.partition(':')",
  "    if not sep:",
  "        where, name = 'query', target",
  "    if where == 'body' and name.startswith('/'):",
  "        body = dict(nxt.get('body') or {})",
  "        keys = name.split('/')[1:]",
  "        at: Dict[str, Any] = body",
  "        for key in keys[:-1]:",
  "            child = at.get(key)",
  "            child = child if isinstance(child, dict) else {}",
  "            at[key] = child",
  "            at = child",
  "        at[keys[-1]] = value",
  "        nxt['body'] = body",
  "    else:",
  "        nxt[_arg_key(target)] = value",
  "    return nxt",
  "",
  "def _number(value: Any, fallback: float) -> float:",
  "    try:",
  "        return float(value)  # type: ignore[arg-type]",
  "    except (TypeError, ValueError):",
  "        return fallback",
  "",
];

const REQUEST_RUNTIME = `    def _request(
        self,
        operation_id: str,
        method: str,
        path_template: str,
        *,
        path: Optional[Dict[str, Any]] = None,
        query: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, Any]] = None,
        json_body: Any = None,
    ) -> Any:
        if operation_id in _NOT_PROVEN:
            raise RuntimeError(f"NOT_PROVEN: do it once in the page, then rebuild ({operation_id})")
        path_text = path_template
        for key, value in (path or {}).items():
            path_text = path_text.replace("{" + key + "}", quote(str(value), safe=""))
        clean_query = {k: v for k, v in (query or {}).items() if v is not None}
        target = self._origin + path_text + (("?" + urlencode(clean_query, doseq=True)) if clean_query else "")
        url = self._proxy_url + "/" + quote(target, safe="")
        data = json.dumps(json_body).encode("utf-8") if json_body is not None else None
        request_headers = {"Accept": "application/json"}
        for key, value in (headers or {}).items():
            if value is not None:
                request_headers[key] = str(value)
        if data is not None:
            request_headers["Content-Type"] = "application/json"
        if self._token:
            request_headers["Authorization"] = f"Bearer {self._token}"
        request = Request(url, data=data, headers=request_headers, method=method)
        try:
            with urlopen(request, timeout=self._timeout) as response:
                raw = response.read()
                status = response.status
                content_type = response.headers.get("Content-Type", "")
        except HTTPError as error:
            raw = error.read()
            status = error.code
            content_type = error.headers.get("Content-Type", "") if error.headers else ""
        text = raw.decode("utf-8", errors="replace")
        if status >= 400:
            raise RuntimeError(f"{operation_id} failed: HTTP {status}: {text[:500]}")
        if not text:
            return None
        if "json" in content_type or text.lstrip()[:1] in "{[":
            try:
                return json.loads(text)
            except ValueError:
                return text
        return text

    def _pages(
        self,
        operation_id: str,
        fetch: Any,
        values: Dict[str, Any],
    ) -> Iterator[Any]:
        paging = _PAGING.get(operation_id)
        if not paging:
            return
        current = dict(values)
        for _ in range(1000):
            body = fetch(current)
            pointer_items = paging.get("itemsPointer")
            items = _first_array(_pointer(body, pointer_items)) if pointer_items else _first_array(body)
            yield from items
            param = paging.get("param")
            if not param or not items:
                return
            if paging.get("hasMorePointer") and _pointer(body, paging.get("hasMorePointer")) is False:
                return
            style = paging.get("style")
            if style in ("cursor", "link"):
                nxt = _pointer(body, paging.get("nextPointer"))
            elif style == "offset":
                nxt = _number(current.get(_arg_key(param)), 0) + len(items)
            else:
                nxt = _number(current.get(_arg_key(param)), 1) + 1
            if nxt is None or nxt == "":
                return
            current = _set_param(current, param, nxt)
`;

function dictFields(
  schema: JsonSchema | undefined,
): { key: string; type: string; required: boolean }[] {
  return schemaFields(schema, 1).map((f) => ({
    ...f,
    key: dictFieldKey(f.key.replace(/^"(.*)"$/, "$1")),
  }));
}

function pythonHeaderLines(
  model: SiteModel,
  className: string,
  origin: string,
  writes: string[],
  paging: Record<string, unknown>,
): string[] {
  return [
    `"""Typed Python client for ${model.site}, generated by graft compile --lang py.`,
    "",
    "Zero dependencies beyond the standard library. Every call goes through",
    `graft auth-proxy --allow ${model.site} --browser <profile> into your signed-in Chrome, so the site sees your real session.`,
    "No secret is embedded in this file: pass the proxy URL and token as arguments, or set",
    "GRAFT_AUTH_PROXY_URL and GRAFT_TOKEN (a token from `graft mcp token create`).",
    '"""',
    "from __future__ import annotations",
    "",
    "import json",
    "import os",
    "from typing import Any, Dict, Iterator, List, Literal, Optional, TypedDict, Union",
    "from urllib.error import HTTPError",
    "from urllib.parse import quote, urlencode",
    "from urllib.request import Request, urlopen",
    "",
    `__all__ = [${JSON.stringify(className)}]`,
    "",
    `ORIGIN = ${JSON.stringify(origin)}`,
    `SITE = ${JSON.stringify(model.site)}`,
    `DEFAULT_PROXY_URL = "http://127.0.0.1:4792"`,
    `_NOT_PROVEN = frozenset(${JSON.stringify(writes)})`,
    `_PAGING: Dict[str, Any] = ${JSON.stringify(paging)}`,
    "",
  ];
}

function pythonComponentLines(model: SiteModel): string[] {
  const out: string[] = [];
  for (const [name, schema] of Object.entries(model.components)) {
    const fields = dictFields(schema);
    const typeName = pascal(name);
    if (fields.length) out.push(...typedDictFor(typeName, fields));
    else out.push(`${typeName} = ${pyType(schema, 1)}`, "");
  }
  return out;
}

function pythonOperationTypeLines(operation: Operation): string[] {
  const base = pascal(operation.id);
  const fields = methodParams(operation).map(({ param }) => ({
    key: dictFieldKey(param.name),
    type: pyType(param.schema),
    required: param.in === "path",
  }));
  const out = [...typedDictFor(`${base}Params`, fields)];
  if (operation.requestBody)
    out.push(...typedDictFor(`${base}Body`, dictFields(operation.requestBody.schema)));
  const response = responseSchema(operation);
  const responseFields = dictFields(response);
  if (responseFields.length && !(response && typeof response.$ref === "string"))
    out.push(...typedDictFor(`${base}Response`, responseFields));
  else out.push(`${base}Response = ${pyType(response)}`, "");
  return out;
}

function pythonClassLines(model: SiteModel, className: string): string[] {
  return [
    `class ${className}:`,
    `    """Calls ${model.site} through graft auth-proxy, as your signed-in Chrome."""`,
    "",
    "    def __init__(",
    "        self,",
    "        proxy_url: Optional[str] = None,",
    "        token: Optional[str] = None,",
    "        *,",
    "        origin: Optional[str] = ORIGIN,",
    "        timeout: float = 30.0,",
    "    ) -> None:",
    `        self._proxy_url = (`,
    `            proxy_url`,
    `            or os.environ.get("GRAFT_AUTH_PROXY_URL")`,
    `            or os.environ.get("GRAFT_PROXY_URL")`,
    `            or DEFAULT_PROXY_URL`,
    `        ).rstrip("/")`,
    `        self._token = (`,
    `            token`,
    `            if token is not None`,
    `            else (os.environ.get("GRAFT_TOKEN") or os.environ.get("GRAFT_AUTH_PROXY_TOKEN") or "")`,
    `        )`,
    `        self._origin = (origin or ORIGIN).rstrip("/")`,
    `        self._timeout = timeout`,
    "",
    "    @property",
    "    def proxy_url(self) -> str:",
    "        return self._proxy_url",
    "",
    "    @property",
    "    def origin(self) -> str:",
    "        return self._origin",
    "",
    REQUEST_RUNTIME,
  ];
}

/** First host labels that serve assets, never the site API: a client must not target them. */
const ASSET_HOST_LABELS = new Set([
  "cdn",
  "static",
  "assets",
  "asset",
  "media",
  "img",
  "images",
  "files",
  "content",
]);

function originOf(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value.replace(/\/+$/, "");
  }
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "";
  }
}

interface OriginScore {
  origin: string;
  ops: number;
  exactSite: boolean;
  labels: number;
  index: number;
}

/**
 * The site's primary API origin for the Python client: the origin its API operations ran
 * against, preferring the site apex, and NEVER a `cdn.*`/`static.*` (or other asset) host —
 * `model.origins[0]` used to pick `cdn.discordapp.com` for discord.com. When only asset
 * origins were recorded, fall back to the site itself rather than an asset host.
 */
export function pickPythonOrigin(model: SiteModel): string {
  const site = model.site.toLowerCase().replace(/^www\./, "");
  const opCounts = new Map<string, number>();
  for (const op of model.operations) {
    const origin = originOf(op.origin);
    opCounts.set(origin, (opCounts.get(origin) ?? 0) + 1);
  }
  const candidates = [...new Set(model.origins.map(originOf))]
    .map((origin, index): OriginScore => {
      const host = hostOf(origin).replace(/^www\./, "");
      return {
        origin,
        ops: opCounts.get(origin) ?? 0,
        exactSite: host === site,
        labels: host ? host.split(".").length : Number.MAX_SAFE_INTEGER,
        index,
      };
    })
    .filter((c) => !ASSET_HOST_LABELS.has(hostOf(c.origin).split(".")[0] ?? ""));
  const best = candidates.sort(
    (a, b) =>
      b.ops - a.ops ||
      Number(b.exactSite) - Number(a.exactSite) ||
      a.labels - b.labels ||
      a.index - b.index,
  )[0];
  return best?.origin ?? `https://${model.site}`;
}

export function generatePythonClient(model: SiteModel): PythonClient {
  const className = `${pascal(model.site.replace(/\./g, " "))}Client`;
  const origin = pickPythonOrigin(model);
  const writes = model.operations
    .filter((op) => isWrite(op) && !provenWrite(op))
    .map((op) => op.id);
  const paging: Record<string, unknown> = {};
  for (const op of model.operations) if (op.pagination) paging[op.id] = op.pagination;
  const out: string[] = [
    ...pythonHeaderLines(model, className, origin, writes, paging),
    ...pythonComponentLines(model),
  ];
  for (const operation of model.operations) out.push(...pythonOperationTypeLines(operation));
  if (Object.keys(paging).length) out.push(...PAGING_HELPERS);
  out.push(...pythonClassLines(model, className));
  for (const operation of model.operations) out.push(...methodLines(model, operation));
  const firstRead = model.operations.find((op) => !isWrite(op))?.id;
  out.push(
    `def create_${snakeName(className.replace(/Client$/, ""))}(`,
    "    proxy_url: Optional[str] = None, token: Optional[str] = None, **kwargs: Any",
    `) -> ${className}:`,
    `    return ${className}(proxy_url, token, **kwargs)`,
    "",
  );
  return { source: out.join("\n"), ...(firstRead ? { firstRead } : {}) };
}
