import {
  classifyReplayError,
  code as readSiteCode,
  federate,
  inputParams,
  listSites,
  prepareShape,
  projectShape,
  serve as serveSites,
  siteMapper,
  siteName,
  watch as watchOperation,
  type FederateTarget,
} from "@browserkit/tools/site-to-api";
import { callParams, flag, has, list, type Args } from "../args.js";
import { out, printJson, printRows } from "../output.js";
import type { Command } from "../usage.js";
import { mappedModel } from "./site-map.js";

// Using a mapped site: list it, list what it can do, call one, watch one, ask several at once.

async function readCode(args: Args): Promise<number> {
  const url = args.positional[0];
  if (!url) throw new Error("Usage: browserkit code <url> [--grep text] [--max-files n]");
  const grep = list(args, "grep");
  printJson(
    await readSiteCode(url, {
      ...(grep.length ? { grep } : {}),
      ...(flag(args, "max-files") ? { maxFiles: Number(flag(args, "max-files")) } : {}),
      ...(flag(args, "max-bytes") ? { maxBytes: Number(flag(args, "max-bytes")) } : {}),
    }),
  );
  return 0;
}

async function sites(args: Args): Promise<number> {
  const sites = await listSites();
  if (has(args, "json")) printJson(sites);
  else
    printRows(
      sites.map((site) => [site.site, `${site.operations} operations`, site.updated.slice(0, 10)]),
    );
  return 0;
}

async function ops(args: Args): Promise<number> {
  const site = args.positional[0];
  if (!site) throw new Error("Usage: browserkit ops <site> [--json]");
  const model = await mappedModel(site);
  if (has(args, "json")) {
    printJson({
      site: model.site,
      operations: model.operations.map((op) => {
        const inputs = inputParams(op);
        return {
          id: op.id,
          method: op.method,
          path: op.path,
          inputs: inputs.map((param) => param.name),
          defaults: Object.fromEntries(
            inputs
              .filter((param) => param.default !== undefined)
              .map((param) => [param.name, param.default]),
          ),
          examples: Object.fromEntries(
            inputs
              .filter((param) => param.examples?.length)
              .map((param) => [param.name, param.examples?.[0]]),
          ),
          role: op.role,
          capabilities: op.capabilities ?? [],
          volatile: op.volatile ?? [],
        };
      }),
      pages: model.pages.map((page) => ({ id: page.id, path: page.path })),
    });
    return 0;
  }
  for (const op of model.operations) {
    const inputs = inputParams(op).map((param) => param.name);
    const capabilities = op.capabilities?.length ? `\t[${op.capabilities.join(", ")}]` : "";
    const volatile = op.volatile?.length ? `\tvolatile: ${op.volatile.join(", ")}` : "";
    out(`${op.id}\t${op.method} ${op.path}\t${inputs.join(", ")}${capabilities}${volatile}`);
  }
  for (const page of model.pages) out(`${page.id}\tPAGE ${page.path}`);
  return 0;
}

export async function call(args: Args, browserIdentity?: string): Promise<number> {
  const [site, operation, json] = args.positional;
  if (!site || !operation)
    throw new Error(
      "Usage: browserkit call <site> <operation> [json] [--param k=v] [--shape name] [--all] [--max-items n] [--transport page|direct]",
    );
  const transport = flag(args, "transport");
  if (browserIdentity && transport === "direct")
    throw new Error(
      "EXECUTION_LOCATION_UNSUPPORTED: --transport direct cannot use a selected browser.",
    );
  const api = await siteMapper(
    site,
    browserIdentity
      ? { browserIdentity, transport: "page", session: false, refreshSession: false }
      : transport === "page" || transport === "direct"
        ? { transport }
        : {},
  );
  const params = callParams(args, json);
  const shapeName = flag(args, "shape");
  const shape = shapeName ? await prepareShape(api.site, operation, shapeName) : undefined;
  const project = (value: unknown) => (shape ? projectShape(value, shape.fields) : value);
  const started = performance.now();
  if (has(args, "all") || flag(args, "max-items")) {
    const items: unknown[] = [];
    for await (const item of api.paginate(operation, params, {
      maxItems: Number(flag(args, "max-items") ?? 10_000),
    }))
      items.push(item);
    callReceipt(args, performance.now() - started);
    printJson(project(items));
    return 0;
  }
  const result = await (async () => {
    try {
      return api.pageEndpoint(operation)
        ? await api.fetchPage(operation, params as Record<string, string>)
        : await api.call(operation, params);
    } catch (error) {
      const replayCode = classifyReplayError(error);
      if (replayCode && error instanceof Error && !error.message.includes(`[${replayCode}]`)) {
        const tagged = new Error(`[${replayCode}] ${error.message}`) as Error & {
          replayCode: string;
          code: string;
          cause: unknown;
        };
        tagged.replayCode = replayCode;
        tagged.code = replayCode;
        tagged.cause = error;
        throw tagged;
      }
      throw error;
    }
  })();
  callReceipt(args, performance.now() - started);
  printJson(project(result));
  return 0;
}

/** `0.4 s`, `34 s`: the same rounding as Graft's answer receipt. */
function receiptSeconds(ms: number): string {
  const seconds = ms / 1000;
  return `${seconds < 10 ? (Math.round(seconds * 10) / 10).toFixed(1) : String(Math.round(seconds))} s`;
}

/** One line on stderr, so stdout stays the JSON answer. Silent with --json. */
function callReceipt(args: Args, ms: number): void {
  if (has(args, "json")) return;
  process.stderr.write(`${receiptSeconds(ms)} · site API · no model\n`);
}

async function watch(args: Args): Promise<number> {
  const [site, operation, json] = args.positional;
  if (!site || !operation)
    throw new Error(
      "Usage: browserkit watch <site> <operation> [json] [--key field] [--items path] [--name n]",
    );
  const options = Object.fromEntries(
    (["key", "items", "name"] as const).flatMap((name) => {
      const value = flag(args, name);
      return value ? [[name, value]] : [];
    }),
  );
  printJson(await watchOperation(site, operation, callParams(args, json), options));
  return 0;
}

/** `site:operation` (or `site:operation:{"q":"x"}`) → a federate target. */
function federateTarget(entry: string, shared: Record<string, unknown>): FederateTarget {
  const [site, operation, ...rest] = entry.split(":");
  if (!site || !operation) throw new Error(`federate needs <site>:<operation>, not "${entry}"`);
  if (!rest.length) return { site, operation, params: shared };
  return { site, operation, params: JSON.parse(rest.join(":")) as Record<string, unknown> };
}

async function runFederate(args: Args): Promise<number> {
  if (!args.positional.length)
    throw new Error(
      'Usage: browserkit federate <site>:<operation> [<site>:<operation> ...] [--params \'{"q":"x"}\'] [--key field]',
    );
  const shared = callParams(args);
  const key = flag(args, "key");
  const maxItems = flag(args, "max-items");
  const timeout = flag(args, "timeout");
  const concurrency = flag(args, "concurrency");
  const result = await federate(
    args.positional.map((entry) => federateTarget(entry, shared)),
    {
      ...(key ? { keyBy: key } : {}),
      ...(maxItems ? { maxItems: Number(maxItems) } : {}),
      ...(timeout ? { timeoutMs: Number(timeout) } : {}),
      ...(concurrency ? { concurrency: Number(concurrency) } : {}),
      ...(has(args, "first-wins") ? { firstWins: true } : {}),
    },
  );
  printJson(result);
  return 0;
}

async function rest(args: Args): Promise<number> {
  const port = flag(args, "port");
  const site = args.positional[0];
  const server = await serveSites({
    ...(port ? { port: Number(port) } : {}),
    ...(site ? { site: siteName(site) } : {}),
  });
  out(
    site
      ? `Serving ${siteName(site)} at ${server.url}/sites/${encodeURIComponent(siteName(site))}/docs`
      : `Serving every mapped site at ${server.url}/#token=${server.token}`,
  );
  out(`Calls need the header x-site-to-api-token: ${server.token}`);
  await new Promise(() => undefined);
  return 0;
}

export const sitesCommand: Command = {
  name: "sites",
  group: "Use a site",
  summary: "list mapped sites",
  help: `Usage: browserkit sites [--json]

  --json   one JSON object per site, with its operation count and update date

Mapped sites only. Sites agents may not use at all are kept separately with
\`browserkit block|unblock|blocked\`.`,
  run: sites,
};

export const opsCommand: Command = {
  name: "ops",
  group: "Use a site",
  summary: "list what a mapped site can do, with its inputs and capabilities",
  help: `Usage: browserkit ops <site> [--json]

Each operation shows its inputs, what it is for (search, list, detail, price, availability) and
where in its answer a value is minted per call and expires (volatile).`,
  run: ops,
};

export const callCommand: Command = {
  name: "call",
  group: "Program",
  summary: "call one operation of a mapped site",
  help: `Usage: browserkit call <site> <operation> [json]
       browserkit call <site> <operation> --param <name>=<value> ...

  --param k=v          one input (repeatable); a JSON object fills many at once
  --shape <name>       project the answer through a saved output shape (graft sites shape set)
  --all                walk every page of a paginated operation
  --max-items <n>      stop after n items (implies --all)
  --transport <t>      page (inside the site, with its cookies and signing) or direct (from Node)
  --json               accepted for symmetry: the answer is always JSON`,
  run: call,
};

export const watchCommand: Command = {
  name: "watch",
  group: "Use a site",
  summary: "only the items new or changed since the last watch of that operation",
  help: `Usage: browserkit watch <site> <operation> [json] [--key field] [--items path] [--name n]

  --key <field>     the field that identifies an item (default: id, url, link, href, or a hash)
  --items <path>    dot path to the list in the answer (default: the answer, or its largest list)
  --name <n>        keep a separate history per watch name
  --json            accepted for symmetry: the answer is always JSON`,
  run: watch,
};

export const federateCommand: Command = {
  name: "federate",
  group: "Use a site",
  summary: "ask several mapped sites the same question, and keep the provenance",
  help: `Usage: browserkit federate <site>:<operation> [<site>:<operation> ...] [--params '<json>']

  --params <json>    inputs for every site unless a target carries its own
                     (site:operation:{"q":"lamp"} for one)
  --key <field>      dedupe items across sites by this field
  --max-items <n>    items to take from each site
  --timeout <ms>     per-site deadline
  --concurrency <n>  sites asked at once (default 4)
  --first-wins       stop at the first site that answers with items

Every item says which site answered it; a site that fails, times out or is signed out lands in
\`misses\` with its kind instead of failing the answer.`,
  run: runFederate,
};

export const restCommand: Command = {
  name: "rest",
  group: "Use a site",
  summary: "serve a local REST API and docs for every mapped site, or one of them",
  help: `Usage: browserkit rest [site] [--port <n>]

Prints the URL and the token calls need (header x-site-to-api-token). With a site, only that
site's routes answer.`,
  run: rest,
};

export const codeCommand: Command = {
  name: "code",
  group: "Use a site",
  summary: "read a site's routes, JS chunks, source maps, robots and sitemap",
  help: `Usage: browserkit code <url> [--grep text] [--max-files n] [--max-bytes n]

Fetches the page and every same-origin JS chunk, route manifests, source maps, robots.txt and
sitemap.xml. --grep returns matching lines with file, line and context.`,
  run: readCode,
};

export const useGroup = [
  codeCommand,
  sitesCommand,
  opsCommand,
  callCommand,
  watchCommand,
  federateCommand,
  restCommand,
];
