// graft pdf: fixtures are built in memory with pdf-lib, so no binary PDFs live in the repo.
import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";
import {
  PdfError,
  fillPdf,
  inspectPdf,
  mergePdfs,
  pageRange,
  rotatePdf,
  showTextOperands,
  splitPdf,
} from "../dist/pdf.js";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pdfCommand, runPdf } from "../dist/pdf-cmd.js";

async function formPdf({ xfa = false, pages = 1 } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let index = 0; index < pages; index += 1)
    doc.addPage([300, 300]).drawText(`Page ${index + 1} Hello`, { x: 20, y: 250, size: 12, font });
  const page = doc.getPage(0);
  const form = doc.getForm();
  form.createTextField("name").addToPage(page, { x: 20, y: 200, width: 150, height: 20 });
  form.createCheckBox("agree").addToPage(page, { x: 20, y: 170, width: 12, height: 12 });
  const radio = form.createRadioGroup("plan");
  radio.addOptionToPage("basic", page, { x: 20, y: 140, width: 12, height: 12 });
  radio.addOptionToPage("pro", page, { x: 40, y: 140, width: 12, height: 12 });
  const dropdown = form.createDropdown("country");
  dropdown.addOptions(["IN", "US"]);
  dropdown.addToPage(page, { x: 20, y: 100, width: 100, height: 20 });
  if (xfa) form.acroForm.dict.set(PDFName.of("XFA"), PDFString.of("<xdp:xdp/>"));
  return doc.save({ updateFieldAppearances: !xfa });
}

test("inspect lists pages, text and every AcroForm field", async () => {
  const report = await inspectPdf(await formPdf({ pages: 2 }));
  assert.equal(report.pages, 2);
  assert.equal(report.xfa, false);
  assert.match(report.text[0], /Page 1 Hello/);
  assert.match(report.text[1], /Page 2 Hello/);
  const kinds = Object.fromEntries(report.fields.map((field) => [field.name, field.kind]));
  assert.deepEqual(kinds, { name: "text", agree: "checkbox", plan: "radio", country: "dropdown" });
  assert.deepEqual(report.fields.find((field) => field.name === "plan").options, ["basic", "pro"]);
});

test("fill sets text, checkbox, radio and dropdown and reads back", async () => {
  const filled = await fillPdf(await formPdf(), {
    name: "Asha",
    agree: true,
    plan: "pro",
    country: "IN",
  });
  const values = Object.fromEntries(
    (await inspectPdf(filled)).fields.map((field) => [field.name, field.value]),
  );
  assert.deepEqual(values, { name: "Asha", agree: true, plan: "pro", country: ["IN"] });
});

test("fill refuses unknown fields, bad options and XFA forms with codes", async () => {
  const bytes = await formPdf();
  await assert.rejects(
    fillPdf(bytes, { nope: "x" }),
    (e) => e instanceof PdfError && e.code === "UNKNOWN_FIELD",
  );
  await assert.rejects(fillPdf(bytes, { plan: "gold" }), (e) => e.code === "BAD_VALUE");
  const xfa = await formPdf({ xfa: true });
  assert.equal((await inspectPdf(xfa)).xfa, true);
  await assert.rejects(fillPdf(xfa, { name: "x" }), (e) => e.code === "XFA_UNSUPPORTED");
  const rotated = await rotatePdf(xfa, 90);
  assert.equal((await inspectPdf(rotated)).xfa, true, "rotate keeps the XFA data");
});

test("flatten removes the fields", async () => {
  const flat = await fillPdf(await formPdf(), { name: "A" }, { flatten: true });
  assert.equal((await inspectPdf(flat)).fields.length, 0);
});

test("merge, split and rotate", async () => {
  const merged = await mergePdfs([await formPdf({ pages: 2 }), await formPdf({ pages: 1 })]);
  assert.equal((await inspectPdf(merged)).pages, 3);
  const parts = await splitPdf(merged, ["1-2", "3"]);
  assert.deepEqual(
    await Promise.all(parts.map(async (part) => (await inspectPdf(part)).pages)),
    [2, 1],
  );
  assert.equal((await splitPdf(merged)).length, 3);
  const rotated = await PDFDocument.load(await rotatePdf(merged, 90, "2"));
  assert.deepEqual(
    rotated.getPages().map((page) => page.getRotation().angle),
    [0, 90, 0],
  );
  await assert.rejects(rotatePdf(merged, 45), (e) => e.code === "BAD_VALUE");
});

test("page ranges and text operators", () => {
  assert.deepEqual(pageRange("1-2,4", 5), [0, 1, 3]);
  assert.deepEqual(pageRange(undefined, 2), [0, 1]);
  assert.throws(
    () => pageRange("3-9", 4),
    (e) => e.code === "BAD_RANGE",
  );
  assert.equal(
    showTextOperands("BT (Hi \\(you\\)) Tj ET BT [(A) -20 (B)] TJ <4344> Tj ET").trim(),
    "Hi (you)\nABCD",
  );
});

test("graft pdf prints a structured error for XFA under --json", async () => {
  const files = new Map([["in.pdf", await formPdf({ xfa: true })]]);
  const io = { stdout: "", stderr: "" };
  const code = await runPdf(
    { positional: ["fill", "in.pdf"], flags: { values: '{"name":"x"}', json: true } },
    {
      read: async (path) => files.get(path),
      write: async (path, bytes) => void files.set(path, bytes),
      stdout: (text) => (io.stdout += text),
      stderr: (text) => (io.stderr += text),
    },
  );
  assert.equal(code, 2);
  assert.equal(JSON.parse(io.stdout).error.code, "XFA_UNSUPPORTED");
});

test("graft pdf fill writes <file>.filled.pdf", async () => {
  const files = new Map([["dir/in.pdf", await formPdf()]]);
  const io = { stdout: "", stderr: "" };
  const code = await runPdf(
    { positional: ["fill", "dir/in.pdf"], flags: { values: '{"agree":"yes"}' } },
    {
      read: async (path) => files.get(path),
      write: async (path, bytes) => void files.set(path, bytes),
      stdout: (text) => (io.stdout += text),
      stderr: (text) => (io.stderr += text),
    },
  );
  assert.equal(code, 0);
  assert.equal(io.stdout.trim(), "dir/in.filled.pdf");
  const agree = (await inspectPdf(files.get("dir/in.filled.pdf"))).fields.find(
    (f) => f.name === "agree",
  );
  assert.equal(agree.value, true);
});

test("graft pdf fill accepts the documented --values <json> space form", async () => {
  const dir = await mkdtemp(join(tmpdir(), "g4pdf-"));
  const input = join(dir, "in.pdf");
  const values = join(dir, "values.json");
  await writeFile(input, await formPdf());
  await writeFile(values, JSON.stringify({ name: "Space Form" }));
  const argv = process.argv;
  process.argv = [
    "node",
    "graft",
    "pdf",
    "fill",
    input,
    "--values",
    "@" + values,
    "--out",
    join(dir, "out.pdf"),
  ];
  try {
    const code = await pdfCommand().run({
      positional: ["fill", input],
      flags: { out: join(dir, "out.pdf") },
    });
    assert.equal(code, 0);
  } finally {
    process.argv = argv;
  }
  const filled = await inspectPdf(new Uint8Array(await readFile(join(dir, "out.pdf"))));
  assert.equal(filled.fields.find((f) => f.name === "name").value, "Space Form");
});
