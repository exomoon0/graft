import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { findChromeBinary } from "./chrome-discovery.js";

// Three explicit setup modes ordered from least to most demanding.
// Graft never silently escalates from http -> isolated -> extension.

export type SetupMode = "http" | "isolated" | "extension";

export interface SetupModeSpec {
  mode: SetupMode;
  label: string;
  summary: string;
  prerequisites: string[];
  escalationNote: string;
  touchesPersonalChrome: boolean;
  requiresExtension: boolean;
  requiresDaemon: boolean;
}

export const SETUP_MODE_ORDER: readonly SetupMode[] = ["http", "isolated", "extension"];

export const SETUP_MODES: Record<SetupMode, SetupModeSpec> = {
  http: {
    mode: "http",
    label: "Direct HTTP (recommended default)",
    summary:
      "Runs portable API Index discovery and direct HTTP reads without Chrome, an extension, or a daemon.",
    prerequisites: [
      "Node.js >= 22.19.0",
      "Outbound HTTPS access (or local fixture server / cached index for --offline)",
    ],
    escalationNote:
      "No browser or personal account access. Escalate to --mode isolated or --mode extension only when a task requires a browser session.",
    touchesPersonalChrome: false,
    requiresExtension: false,
    requiresDaemon: false,
  },
  isolated: {
    mode: "isolated",
    label: "Isolated local Chrome",
    summary: "Uses a dedicated local Chrome profile directory separate from your personal browser.",
    prerequisites: [
      "Node.js >= 22.19.0",
      "Local Chrome or Chromium binary on this machine",
      "Dedicated profile directory (never touches personal Chrome data)",
    ],
    escalationNote:
      "Will not attach to personal Chrome or install the extension. Escalate to --mode extension only if you explicitly want existing Chrome tabs/sessions.",
    touchesPersonalChrome: false,
    requiresExtension: false,
    requiresDaemon: false,
  },
  extension: {
    mode: "extension",
    label: "Existing Chrome via extension",
    summary:
      "Connects Graft's daemon, native host, and unpacked extension to your existing Chrome profile.",
    prerequisites: [
      "Node.js >= 22.19.0",
      "Google Chrome running on this machine",
      "Unpacked Graft extension loaded at chrome://extensions",
    ],
    escalationNote:
      "Highest privilege mode: accesses your existing Chrome profile only after explicit extension pairing.",
    touchesPersonalChrome: true,
    requiresExtension: true,
    requiresDaemon: true,
  },
};

export interface SetupModeCheckResult {
  ok: boolean;
  mode: SetupMode;
  spec: SetupModeSpec;
  preparedDir?: string | undefined;
  chromeBinary?: string | null | undefined;
  nodeVersion: string;
  silentEscalation: false;
  nextSteps: string[];
  detail: string;
}

export function parseSetupMode(raw: string | undefined): SetupMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "http" || normalized === "isolated" || normalized === "extension")
    return normalized;
  return undefined;
}

export function formatAllSetupModes(): string[] {
  const lines = ["Graft setup modes (least to most demanding — zero silent escalation):", ""];
  for (const mode of SETUP_MODE_ORDER) {
    const spec = SETUP_MODES[mode];
    lines.push(`  ${spec.mode.padEnd(10)} ${spec.label}`);
    lines.push(`             ${spec.summary}`);
    lines.push(`             Prerequisites: ${spec.prerequisites.join("; ")}`);
    lines.push(`             Escalation: ${spec.escalationNote}`);
    lines.push("");
  }
  lines.push(
    "Run `graft setup --mode <http|isolated|extension> [--yes] [--json]` to configure one.",
  );
  return lines;
}

export async function runHttpModeSetup(dataDir: string): Promise<SetupModeCheckResult> {
  const indexDir = join(dataDir, "api-index");
  await mkdir(indexDir, { recursive: true });
  return {
    ok: true,
    mode: "http",
    spec: SETUP_MODES.http,
    preparedDir: indexDir,
    nodeVersion: process.version,
    silentEscalation: false,
    detail: `Direct HTTP mode ready. Local API Index cache prepared at ${indexDir}. No browser or extension configured.`,
    nextSteps: [
      "Run `graft index list` to inspect the API Index.",
      "Run `graft index call <siteId> <opId> '{...}'` for direct HTTP reads.",
      "Run `graft scrape <url> --render static` for plain HTTP page reads.",
    ],
  };
}

export async function runIsolatedModeSetup(
  dataDir: string,
  findChrome: () => Promise<string | undefined> = () => findChromeBinary(),
): Promise<SetupModeCheckResult> {
  const profileDir = join(dataDir, "isolated-chrome");
  await mkdir(profileDir, { recursive: true });
  const chromeBinary = (await findChrome().catch(() => undefined)) ?? null;
  if (!chromeBinary) {
    return {
      ok: false,
      mode: "isolated",
      spec: SETUP_MODES.isolated,
      preparedDir: profileDir,
      chromeBinary: null,
      nodeVersion: process.version,
      silentEscalation: false,
      detail:
        "Isolated Chrome mode requires a local Chrome or Chromium binary, and none was found. Refusing to fall back to personal Chrome or extension mode.",
      nextSteps: [
        "Install Chrome or Chromium, then re-run `graft setup --mode isolated --yes`.",
        "Or use direct HTTP without a browser: `graft setup --mode http --yes`.",
      ],
    };
  }
  return {
    ok: true,
    mode: "isolated",
    spec: SETUP_MODES.isolated,
    preparedDir: profileDir,
    chromeBinary,
    nodeVersion: process.version,
    silentEscalation: false,
    detail: `Isolated local Chrome mode ready using ${chromeBinary} and dedicated profile dir ${profileDir}. Personal Chrome was not touched.`,
    nextSteps: [
      `Dedicated profile directory: ${profileDir}`,
      "No extension was installed and personal Chrome was not accessed.",
      "Use `graft profile` to manage isolated browser sessions.",
    ],
  };
}
