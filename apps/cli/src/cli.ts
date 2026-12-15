#!/usr/bin/env node
// graft. `graft repl` takes a lean path (repl-fast.ts) because agents call it once per step; every
// `graft black` pass-through likewise (black.ts, before any parsing or help interception), every
// `graft record` scripted actions likewise (record-fast.ts), and `graft call|find|status`
// (site-fast.ts). `--version` reads package.json and nothing else. Help prints from the text the
// build wrote (help-fast.ts). Every other command loads the full command line (cli-main.ts).
// A closed pipe (`graft sites --all | head`, `graft stream ... | head`, on macOS, Linux and
// Windows alike) is a normal ending, not a crash: guard stdout and stderr before anything
// can write, so every command exits 0 cleanly when its reader is done.
const { installGlobalEpipeGuard } = await import("./epipe-guard.js");
installGlobalEpipeGuard();
const argv = process.argv.slice(2);
const help = argv.some((arg) => arg === "--help" || arg === "-h");
const helpText =
  help || argv[0] === "help" ? (await import("./help-fast.js")).helpText(argv) : undefined;
const SITE_FAST = new Set(["call", "find", "status"]);
if (["version", "--version", "-v", "-V"].includes(argv[0] ?? "")) {
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    version?: string;
  };
  process.stdout.write(`graft ${manifest.version ?? "unknown"}\n`);
} else if (argv[0] === "black") {
  // Before help: `graft black --help` is graft-black's help, not graft's. `graft help black`
  // (argv[0] === "help") still prints graft's own black help above.
  const { runBlack } = await import("./black.js");
  const { exitAfterFlush } = await import("./exit.js");
  await exitAfterFlush(await runBlack(argv.slice(1)));
} else if (helpText !== undefined) {
  process.stdout.write(helpText + "\n");
} else if (argv[0] === "repl" && !help) {
  const { runRepl } = await import("./repl-fast.js");
  const { exitAfterFlush } = await import("./exit.js");
  await exitAfterFlush(await runRepl(argv));
} else if (
  argv[0] === "record" &&
  !help &&
  ["start", "stop", "mark", "wait", "run", "terminal", "ui", "shoot", "assemble"].includes(
    argv[1] ?? "",
  )
) {
  const { runRecord } = await import("./record-fast.js");
  const { exitAfterFlush } = await import("./exit.js");
  await exitAfterFlush(await runRecord(argv));
} else if (SITE_FAST.has(argv[0] ?? "")) {
  const { runSiteFast } = await import("./site-fast.js");
  const { exitAfterFlush } = await import("./exit.js");
  await exitAfterFlush(await runSiteFast(argv));
} else await import("./cli-main.js");
