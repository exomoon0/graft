import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// graft install: puts an `graft` command on the PATH and links the Graft skill where agents look for
// skills (~/.agents/skills, and ~/.claude/skills unless it already links there), so every agent on
// this machine knows Graft exists and how to use it. The patches-design skill (designing polished
// local Patches pages) is linked beside it when the checkout carries it. A browserkit skill link
// is removed (Graft covers the same browser), never a real folder. Safe to run again.

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const skill = resolve(dirname(cli), "..", "..", "..", "skills", "graft");

function binDirectory(): string {
  if (process.platform === "win32" && process.env.APPDATA) {
    const npm = join(process.env.APPDATA, "npm");
    if ((process.env.PATH ?? "").toLowerCase().includes(npm.toLowerCase())) return npm;
  }
  return join(homedir(), ".local", "bin");
}

async function installCommand(): Promise<string> {
  const folder = binDirectory();
  await mkdir(folder, { recursive: true });
  const node = process.execPath;
  if (process.platform === "win32")
    await writeFile(join(folder, "graft.cmd"), `@"${node}" "${cli}" %*\r\n`);
  const shell = join(folder, "graft");
  await writeFile(
    shell,
    `#!/bin/sh\nexec "${node.replace(/\\/g, "/")}" "${cli.replace(/\\/g, "/")}" "$@"\n`,
  );
  await chmod(shell, 0o755).catch(() => undefined);
  return folder;
}

/**
 * A command nobody can type is not installed. The bin folder is often absent from a fresh
 * PATH (always on Windows when npm's folder is not there, and in macOS zsh), so persist it.
 * Idempotent: running the installer again never grows the PATH or the startup file.
 */
async function addToPath(folder: string): Promise<string | undefined> {
  if (onPath(folder)) return undefined;
  return process.platform === "win32" ? addToWindowsPath(folder) : addToShellProfile(folder);
}

/** Already reachable in this shell (Ubuntu's ~/.profile adds ~/.local/bin, for one): nothing to add. */
function onPath(folder: string): boolean {
  const sep = process.platform === "win32" ? ";" : ":";
  const same = (entry: string) =>
    process.platform === "win32"
      ? resolve(entry).toLowerCase() === resolve(folder).toLowerCase()
      : resolve(entry) === resolve(folder);
  return (process.env.PATH ?? "").split(sep).filter(Boolean).some(same);
}

function addToWindowsPath(folder: string): string | undefined {
  const key = "HKCU\\Environment";
  try {
    let query = "";
    try {
      query = execFileSync("reg.exe", ["query", key, "/v", "Path"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // No user Path value yet (a fresh account): create it below.
    }
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(query);
    const entries = (match?.[1]?.trim() ?? "").split(";").filter(Boolean);
    if (entries.some((entry) => entry.toLowerCase() === folder.toLowerCase())) return undefined;
    // REG_EXPAND_SZ keeps %VARIABLES% intact instead of freezing them into literal paths.
    execFileSync(
      "reg.exe",
      ["add", key, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", [...entries, folder].join(";"), "/f"],
      { stdio: "ignore", windowsHide: true },
    );
    return `Added ${folder} to your user PATH.`;
  } catch {
    return `Add ${folder} to your PATH yourself.`;
  }
}

async function addToShellProfile(folder: string): Promise<string | undefined> {
  const profiles =
    process.platform === "darwin" ? [".zprofile", ".zshrc"] : [".profile", ".bashrc"];
  const line = `export PATH='${folder.replace(/'/g, "'\\''")}':$PATH`;
  const texts = await Promise.all(
    profiles.map(async (name) => ({ name, text: await readProfile(name) })),
  );
  if (texts.some(({ text }) => text?.includes(folder))) return undefined;
  for (const { name, text } of texts) {
    if (text === undefined) continue;
    try {
      await appendFile(join(homedir(), name), `\n# Graft command\n${line}\n`, { mode: 0o600 });
      return `Added ${folder} to ~/${name}.`;
    } catch {
      // Try the next startup file the user's shell reads.
    }
  }
  return `Add ${folder} to your PATH yourself.`;
}

/** The profile's text, or undefined when it cannot be read (an empty string when absent). */
async function readProfile(name: string): Promise<string | undefined> {
  try {
    return await readFile(join(homedir(), name), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

/** Where the link already points, or undefined when nothing is there. */
function linkTarget(path: string): string | undefined {
  try {
    const stats = lstatSync(path);
    return stats.isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : path;
  } catch {
    return undefined;
  }
}

/** Links folder/graft to source, replacing an older link (never a real folder someone made). */
export async function linkSkill(
  folder: string,
  source: string,
  name = "graft",
): Promise<string | undefined> {
  // A skills folder that is itself a link (to ~/.agents/skills) already has the skill.
  const own = linkTarget(folder);
  if (own !== undefined && own !== folder) return undefined;
  const target = join(folder, name);
  const current = linkTarget(target);
  if (current !== undefined && current !== target) await unlink(target).catch(() => rmdir(target));
  else if (current === target)
    throw new Error(`${target} exists and is not a link; remove it first`);
  await mkdir(folder, { recursive: true });
  await symlink(source, target, process.platform === "win32" ? "junction" : "dir");
  return target;
}

/** Links one skill into ~/.agents/skills and ~/.claude/skills, printing each link made. */
async function linkSkillPair(
  shared: string,
  source: string,
  name: string,
  label: string,
): Promise<void> {
  const agents = await linkSkill(shared, source, name);
  // Claude Code reads ~/.claude/skills: link it to the shared copy.
  const claude = await linkSkill(join(homedir(), ".claude", "skills"), join(shared, name), name);
  for (const path of [agents, claude])
    if (path) process.stdout.write(`Linked the ${label} skill at ${path}\n`);
}

/** Removes a browserkit skill junction; a real folder is left alone. */
async function removeBrowserkitSkill(folder: string): Promise<string | undefined> {
  const target = join(folder, "browserkit");
  const current = linkTarget(target);
  if (current === undefined || current === target) return undefined;
  if (!(await isBrowserkitSkill(current))) return undefined;
  await unlink(target).catch(() => rmdir(target));
  return target;
}

async function isBrowserkitSkill(path: string): Promise<boolean> {
  try {
    const skill = await readFile(join(path, "SKILL.md"), "utf8");
    return /^---[\s\S]*?^name:\s*browserkit\s*$/m.test(skill);
  } catch {
    return false;
  }
}

export async function install(skillDirectory = skill): Promise<number> {
  const hasSkill = existsSync(join(skillDirectory, "SKILL.md"));
  const bin = await installCommand();
  process.stdout.write(`Installed the graft command in ${bin}\n`);
  const pathNote = await addToPath(bin);
  if (pathNote) process.stdout.write(`${pathNote} Open a new terminal for graft to be found.\n`);
  if (!hasSkill) {
    process.stdout.write(
      `The Graft skill is not in this checkout (${skillDirectory}); the command is installed without it.\n`,
    );
    return 0;
  }
  const shared = join(homedir(), ".agents", "skills");
  await linkSkillPair(shared, skillDirectory, "graft", "Graft");
  // The Patches design skill ships beside the Graft skill in a full checkout; a
  // graft-only folder (tests, partial installs) simply has no sibling to link.
  const patchesDirectory = resolve(dirname(skillDirectory), "patches-design");
  if (existsSync(join(patchesDirectory, "SKILL.md")))
    await linkSkillPair(shared, patchesDirectory, "patches-design", "Patches design");
  // browserkit's skill duplicates what Graft does; a link to it would show both. Only links go.
  for (const folder of [shared, join(homedir(), ".claude", "skills")]) {
    const removed = await removeBrowserkitSkill(folder);
    if (removed) process.stdout.write(`Removed the browserkit skill link at ${removed}\n`);
  }
  process.stdout.write("Agents started from now on see the skill. Try: graft tools\n");
  return 0;
}
