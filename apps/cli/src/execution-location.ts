// Every CLI command declares where its work runs. A command whose data/browser lives on a
// selected remote must route there or fail explicitly; it never silently reads local files.
export const EXECUTION_LOCATIONS = [
  "local-only",
  "selected-daemon",
  "selected-browser",
  "local-data-with-remote-browser",
  "explicit-source-and-destination",
] as const;
export type ExecutionLocation = (typeof EXECUTION_LOCATIONS)[number];
export type RemoteSupport = "routes" | "reject" | "explicit";

export interface ExecutionDeclaration {
  location: ExecutionLocation;
  remote: RemoteSupport;
}

const localOnly = new Set([
  "install",
  "skill",
  "update",
  "rollback",
  "black",
  "permissions",
  "connections",
  "cache",
  "queue",
  "poll",
  "bundle-diff",
  "xray",
  "cooldowns",
  "events",
  "trace",
  "pdf",
  "sandbox",
  "journal",
  "serve",
  "re",
  "commands",
  "space",
  "proxy",
  "index",
]);

const explicitTarget = new Set(["mcp", "remote"]);

const selectedDaemon = new Set([
  "doctor",
  "settings",
  "tools",
  "tool",
  "browsers",
  "status",
  "attention",
  "automation",
  "routine",
  "watchers",
  "handoff",
  "live",
  "auth-proxy",
  "stream",
  "sql",
  "block",
  "unblock",
  "blocked",
  "approvals",
  "patches",
  "trigger",
  "sites",
]);

const localDataWithRemoteBrowser = new Set([
  "map",
  "build",
  "learn",
  "describe",
  "noise",
  "edit",
  "name",
  "compile",
  "code",
  "call",
  "ops",
  "export",
  "diff",
  "docs",
  "heal",
  "coverage",
  "session",
  "action",
  "channel",
  "signing",
  "capabilities",
  "abilities",
  "actions",
  "recipe",
  "watch",
  "federate",
  "rest",
  "site",
  "tables",
  "forms",
  "workflow",
  "boosts",
  "restrictions",
]);

const explicitSourceAndDestination = new Set(["tab"]);

const selectedBrowser = new Set([
  "tabs",
  "repl",
  "fetch",
  "read",
  "otp",
  "record",
  "crawl",
  "check",
  "scrape",
  "map-urls",
  "search",
  "find",
  "sync",
  "sweep",
  "job",
  "cookies",
  "network",
  "sessions",
  "windows",
  "tab-groups",
  "zoom",
  "dns",
  "profile",
  "cdp",
  "setup",
]);

function declarationFor(name: string): ExecutionDeclaration {
  if (localOnly.has(name)) return { location: "local-only", remote: "reject" };
  if (explicitTarget.has(name)) return { location: "local-only", remote: "explicit" };
  if (selectedDaemon.has(name)) return { location: "selected-daemon", remote: "routes" };
  if (localDataWithRemoteBrowser.has(name))
    return { location: "local-data-with-remote-browser", remote: "routes" };
  if (explicitSourceAndDestination.has(name))
    return { location: "explicit-source-and-destination", remote: "routes" };
  if (selectedBrowser.has(name)) return { location: "selected-browser", remote: "routes" };
  throw new Error(`Undeclared CLI command execution location: ${name}`);
}

export function executionDeclaration(name: string): ExecutionDeclaration {
  return declarationFor(name);
}

/** Fails closed when a local-only command is given an explicit remote target. */
export function assertRemoteCommandAllowed(name: string, remote: string): void {
  const declaration = declarationFor(name);
  if (declaration.remote === "reject")
    throw new Error(
      `EXECUTION_LOCATION_UNSUPPORTED: graft ${name} is ${declaration.location} and cannot run against --host ${remote}; run it on ${remote} or omit --host.`,
    );
}
