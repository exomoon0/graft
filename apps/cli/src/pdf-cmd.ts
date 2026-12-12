import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  PdfError,
  fillPdf,
  inspectPdf,
  mergePdfs,
  rotatePdf,
  splitPdf,
  type PdfFillValue,
  type PdfInspection,
} from "./pdf.js";

// `graft pdf inspect|fill|merge|split|rotate`: local PDF work, no browser and no model.

export interface PdfIo {
  read: (path: string) => Promise<Uint8Array>;
  write: (path: string, bytes: Uint8Array) => Promise<void>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const realIo: PdfIo = {
  read: async (path) => new Uint8Array(await readFile(path)),
  write: async (path, bytes) => writeFile(path, bytes),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const USAGE = `Usage: graft pdf inspect <file> [--json] [--fields-only]
       graft pdf fill <file> --values '<json>'|@values.json [--out <file>] [--flatten]
       graft pdf merge <file> <file>... --out <file>
       graft pdf split <file> [--pages 1-2,3] [--out-dir <dir>]
       graft pdf rotate <file> --angle 90|180|270 [--pages 1-3] [--out <file>]`;

const HELP = `${USAGE}

Local PDF work with no browser. inspect lists the pages, each page's text and every AcroForm
field (text, checkbox, radio, dropdown, list) with its value and options. fill sets fields by
name from a JSON object (true/false for a checkbox, an option for radio and dropdown, an array
for a list) and writes <file>.filled.pdf unless --out is given; --flatten bakes the values in.
split writes one file per --pages range (one per page without it). An XFA form is refused
with XFA_UNSUPPORTED: fill it in a browser tab instead. Errors exit 2; --json prints
{error: {code, message}}.`;

type Action = (args: Args, io: PdfIo) => Promise<number>;

const ACTIONS: Record<string, Action> = {
  inspect: inspectAction,
  fill: fillAction,
  merge: mergeAction,
  split: splitAction,
  rotate: rotateAction,
};

export async function runPdf(args: Args, io: PdfIo = realIo): Promise<number> {
  const action = ACTIONS[args.positional[0] ?? ""];
  if (!action) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  try {
    return await action(args, io);
  } catch (error) {
    if (!(error instanceof PdfError)) throw error;
    if (has(args, "json"))
      io.stdout(`${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`);
    else io.stderr(`${error.message}\n`);
    return 2;
  }
}

function input(args: Args, index = 1): string {
  const path = args.positional[index];
  if (!path) throw new PdfError("BAD_VALUE", `missing file.\n${USAGE}`);
  return path;
}

const sibling = (path: string, suffix: string) =>
  join(
    path.slice(0, path.length - basename(path).length),
    `${basename(path, extname(path))}.${suffix}.pdf`,
  );

async function inspectAction(args: Args, io: PdfIo): Promise<number> {
  const report = await inspectPdf(await io.read(input(args)));
  const shown = has(args, "fields-only") ? { ...report, text: [] } : report;
  if (has(args, "json")) io.stdout(`${JSON.stringify(shown, null, 2)}\n`);
  else io.stdout(inspectionLines(shown).join("\n") + "\n");
  return 0;
}

export function inspectionLines(report: PdfInspection): string[] {
  const lines = [
    `${report.pages} page(s)${report.encrypted ? ", encrypted" : ""}${report.xfa ? ", XFA form (fill unsupported)" : ""}`,
    `${report.fields.length} field(s)`,
  ];
  for (const field of report.fields) {
    const options = field.options ? ` [${field.options.join(" | ")}]` : "";
    const flags = `${field.required ? " required" : ""}${field.readOnly ? " read-only" : ""}`;
    lines.push(
      `  ${field.name}\t${field.kind}\t${JSON.stringify(field.value ?? null)}${options}${flags}`,
    );
  }
  report.text.forEach((text, index) => lines.push(`--- page ${index + 1} ---`, text));
  return lines;
}

async function fillAction(args: Args, io: PdfIo): Promise<number> {
  const path = input(args);
  const raw = flag(args, "values");
  if (!raw) throw new PdfError("BAD_VALUE", "--values is a JSON object or @file.json");
  const text = raw.startsWith("@")
    ? Buffer.from(await io.read(raw.slice(1))).toString("utf8")
    : raw;
  const values = parseValues(text);
  const out = flag(args, "out") ?? sibling(path, "filled");
  await io.write(
    out,
    await fillPdf(await io.read(path), values, { flatten: has(args, "flatten") }),
  );
  io.stdout(`${out}\n`);
  return 0;
}

function parseValues(text: string): Record<string, PdfFillValue> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PdfError("BAD_VALUE", "--values is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new PdfError("BAD_VALUE", "--values is a JSON object of field name to value");
  return parsed as Record<string, PdfFillValue>;
}

async function mergeAction(args: Args, io: PdfIo): Promise<number> {
  const files = args.positional.slice(1);
  const out = flag(args, "out");
  if (files.length < 2 || !out)
    throw new PdfError("BAD_VALUE", "merge takes two or more files and --out");
  await io.write(out, await mergePdfs(await Promise.all(files.map((file) => io.read(file)))));
  io.stdout(`${out}\n`);
  return 0;
}

async function splitAction(args: Args, io: PdfIo): Promise<number> {
  const path = input(args);
  const ranges = flag(args, "pages")?.split(",");
  const parts = await splitPdf(await io.read(path), ranges);
  const dir = flag(args, "out-dir");
  if (dir) await mkdir(dir, { recursive: true });
  for (const [index, bytes] of parts.entries()) {
    const name = sibling(path, `part${index + 1}`);
    const out = dir ? join(dir, basename(name)) : name;
    await io.write(out, bytes);
    io.stdout(`${out}\n`);
  }
  return 0;
}

async function rotateAction(args: Args, io: PdfIo): Promise<number> {
  const path = input(args);
  const angle = Number(flag(args, "angle") ?? 90);
  const out = flag(args, "out") ?? sibling(path, "rotated");
  await io.write(out, await rotatePdf(await io.read(path), angle, flag(args, "pages")));
  io.stdout(`${out}\n`);
  return 0;
}

export function pdfCommand(): Command {
  return {
    name: "pdf",
    group: "Graft",
    summary: "inspect, fill, merge, split or rotate PDFs locally (AcroForm; XFA refused)",
    help: HELP,
    // "values" is a boolean flag for other commands in the shared args parser
    // (browserkit args BOOLEAN set), so the documented space form never
    // reaches runPdf as a string; read it from argv here, like fetchCommand does.
    run: (args) => {
      if (typeof args.flags.values !== "string") {
        const argv = process.argv.slice(process.argv.indexOf("pdf") + 1);
        const at = argv.indexOf("--values");
        const next = at >= 0 ? argv[at + 1] : undefined;
        if (next !== undefined && !next.startsWith("--")) args.flags.values = next;
      }
      return runPdf(args);
    },
  };
}
