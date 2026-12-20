import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GraftClient, dataDirectory } from "./client.js";
import { appendTrace, traceFieldsOfResult } from "./trace-log.js";

// graft tool / graft tools: the daemon's browser tools (browser_code, browser_tabs,
// browser_context, crawl, site_mapper) and the routine tool, from a shell, one call at a time,
// so an agent can use them in the same session without MCP.

type Json = Record<string, unknown>;
type Content = { type: string; text?: string; data?: string; mimeType?: string };

const TOOL_NAMES = [
  "browser_code",
  "browser_tabs",
  "browser_context",
  "browser_identity",
  "browser_handoff",
  "crawl",
  "site_mapper",
  "routine",
];

/** Every tool with its full guidance, as the daemon describes it; --find narrows to a topic. */
export async function listTools(
  client: GraftClient,
  asJson: boolean,
  find?: string,
): Promise<number> {
  const reply = await client.tool({ kind: "core.tool.list" }, 15_000);
  const all = (reply.tools as { name: string; description: string; inputSchema: Json }[]) ?? [];
  const needle = find?.trim().toLowerCase();
  const tools = needle
    ? all.filter((tool) =>
        `${tool.name}\n${tool.description}\n${JSON.stringify(tool.inputSchema)}`
          .toLowerCase()
          .includes(needle),
      )
    : all;
  if (asJson) process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
  else if (!tools.length) process.stdout.write(`No tool mentions ${JSON.stringify(find)}.\n`);
  else
    for (const tool of tools)
      process.stdout.write(
        `## ${tool.name}\n\n${tool.description}\n\nInput: ${JSON.stringify(tool.inputSchema)}\n\n`,
      );
  return tools.length ? 0 : 1;
}

async function readInput(raw: string | undefined): Promise<Json> {
  if (raw === undefined) return {};
  const text =
    raw === "-"
      ? await readStdin()
      : raw.startsWith("@")
        ? await readFile(raw.slice(1), "utf8")
        : raw;
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The tool input must be a JSON object");
  return parsed as Json;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `--json` keeps the text content and adds the cell's return value plus absolute screenshot
 * paths. Image blocks with no recorded path are saved the same way a plain run saves them.
 */
export async function toolResultJson(
  call: { name: string; session: string },
  reply: Json,
  content: Content[],
): Promise<string> {
  const recorded = Array.isArray(reply.screenshots)
    ? reply.screenshots.filter((item): item is string => typeof item === "string")
    : [];
  const screenshots = recorded.length ? recorded : await imagePaths(content);
  return (
    JSON.stringify(
      {
        tool: call.name,
        session: call.session,
        isError: reply.isError === true,
        content,
        value: "value" in reply ? (reply.value ?? null) : null,
        screenshots,
      },
      null,
      2,
    ) + "\n"
  );
}

async function imagePaths(content: Content[]): Promise<string[]> {
  const folder = join(dataDirectory(), "cli-images");
  const paths: string[] = [];
  for (const [index, part] of content.entries()) {
    if (part.type !== "image" || !part.data) continue;
    await mkdir(folder, { recursive: true });
    const extension = (part.mimeType ?? "image/png").split("/")[1] ?? "png";
    const path = join(folder, `${Date.now()}-${index}.${extension}`);
    await writeFile(path, Buffer.from(part.data, "base64"));
    paths.push(path);
  }
  return paths;
}

/** Screenshots and other images are saved to files; their paths are printed instead. */
async function print(content: Content[], options: { plain?: boolean } = {}): Promise<void> {
  const folder = join(dataDirectory(), "cli-images");
  for (const [index, part] of content.entries()) {
    if (part.type === "text")
      process.stdout.write((options.plain ? plainText(part.text ?? "") : (part.text ?? "")) + "\n");
    else if (part.type === "image" && part.data) {
      await mkdir(folder, { recursive: true });
      const extension = (part.mimeType ?? "image/png").split("/")[1] ?? "png";
      const path = join(folder, `${Date.now()}-${index}.${extension}`);
      await writeFile(path, Buffer.from(part.data, "base64"));
      process.stdout.write(`[image saved: ${path}]\n`);
    }
  }
}

/** key=value arguments, so simple inputs need no JSON quoting: values parse as JSON when they can. */
function fromPairs(pairs: string[]): Json {
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf("=");
      const value = pair.slice(at + 1);
      try {
        return [pair.slice(0, at), JSON.parse(value) as unknown];
      } catch {
        return [pair.slice(0, at), value];
      }
    }),
  );
}

interface ToolInvocation {
  name: string;
  session: string;
  browser?: string;
  input: Json;
  asJson: boolean;
  plain: boolean;
}

/** The tool name, its JSON input and the output flags, from the command's words. */
async function invocationOf(rest: string[]): Promise<ToolInvocation> {
  const [name, ...others] = rest;
  if (!name || !TOOL_NAMES.includes(name))
    throw new Error(
      `Usage: graft tool <${TOOL_NAMES.join("|")}> '<json>' [--session name] [--browser name] [--json]`,
    );
  const valueOf = (flag: string) => {
    const index = others.indexOf(flag);
    return index >= 0 ? { index: index + 1, value: others[index + 1] } : undefined;
  };
  const sessionFlag = valueOf("--session");
  const browserFlag = valueOf("--browser");
  const session = sessionFlag?.value || "cli";
  const ignored = new Set(["--json", "--no-color", "--plain", "--session", "--browser"]);
  const values = new Set([sessionFlag?.index, browserFlag?.index]);
  const inputs = others.filter((arg, index) => !ignored.has(arg) && !values.has(index));
  const pairs = inputs.filter((arg) => /^[A-Za-z_]\w*=/.test(arg));
  const input = pairs.length ? fromPairs(pairs) : await readInput(inputs[0]);
  return {
    name,
    session,
    ...(browserFlag?.value ? { browser: browserFlag.value } : {}),
    input,
    asJson: others.includes("--json"),
    plain: others.includes("--no-color") || !process.stdout.isTTY,
  };
}

function toolCallBody(call: ToolInvocation, adBlock: boolean | undefined): Json {
  return {
    kind: "core.tool.call",
    tool: call.name,
    session: call.session,
    arguments: { ...call.input, ...(call.asJson ? { __uxFull: true } : {}) },
    ...(call.browser ? { browser: call.browser } : {}),
    ...(adBlock !== undefined ? { adBlock } : {}),
  };
}

/** graft tool <name> [json | @file | - | key=value ...] [--session s] [--json] [--no-color] */
export async function runTool(
  client: GraftClient,
  rest: string[],
  options: { adBlock?: boolean } = {},
): Promise<number> {
  const call = await invocationOf(rest);
  const started = Date.now();
  const reply = await client.tool(toolCallBody(call, options.adBlock));
  // One allowlisted trace line per finished call (graft trace). Never the input. The fields are
  // the daemon's envelope derivation (reply tabId/url/actions_completed); the value fallbacks
  // stay for tools whose own result object carries them at the top level.
  const value = (reply.value ?? {}) as Json;
  const trace = traceFieldsOfResult(reply);
  void appendTrace(call.session, {
    op: call.name,
    durationMs: Date.now() - started,
    ok: reply.isError !== true,
    tabId: trace.tabId ?? value.tabId,
    url: trace.url ?? value.url,
    actionsCompleted: trace.actionsCompleted ?? value.actions_completed,
    actions: trace.actions,
  }).catch(() => undefined);
  const content = (reply.content as Content[] | undefined) ?? [];
  const isError = reply.isError === true;
  if (call.asJson) {
    process.stdout.write(await toolResultJson(call, reply, content));
    return isError ? 1 : 0;
  }
  await print(content, { plain: call.plain });
  return isError ? 1 : 0;
}

/** ANSI is a terminal's business; a piped caller gets plain text. */
function plainText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}
