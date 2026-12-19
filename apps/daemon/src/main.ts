import { startStandaloneCore, acquireCoreLock } from "./core-startup.js";
import { parseRemoteEnv, resolveRemoteListenConfig } from "./remote-bind.js";
import { reserveSupervisorOutput } from "./supervisor-output.js";
import { startCoreTransport } from "./core-transport.js";
import { createInterface } from "node:readline";
import { createProductionRuntime } from "./production-runtime.js";
import { startNativeTransport } from "./native-transport.js";
import { readEnvironment } from "./environment.js";
import { installProcessGuard } from "./process-guard.js";
import { watchStalls } from "./stall-watch.js";
import { NativeBootstrapResponseSchema, SUPPORTED_PROTOCOL_VERSION } from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { isSupervisorHealthLine, supervisorHealthLine } from "./health-ping.js";
import { reportManagedFailure } from "./start-report.js";
import { sharedDispatcherGuard, stopSharedDispatcherGuard } from "./dispatcher-guard.js";
import { resetDaemonConnections } from "./wake-reset.js";

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "--core") {
    await startStandaloneCore();
    return;
  }
  if (mode !== "--managed-daemon") {
    process.stderr.write("No production daemon entrypoint exists. Use --managed-daemon.\n");
    process.exitCode = 1;
    return;
  }

  try {
    await runManagedDaemon();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown startup error.";
    reportManagedFailure(message);
    process.stderr.write(`Graft daemon failed to start: ${message}\n`);
    process.exitCode = 1;
  }
}

async function runManagedDaemon(): Promise<void> {
  const writeReply = reserveSupervisorOutput();
  installProcessGuard();
  watchStalls();
  if (readEnvironment("NATIVE_SUPERVISED") !== "1")
    throw new Error("Managed daemon startup requires the Native Messaging supervisor.");
  const dataDirectory = readEnvironment("NATIVE_DATA_DIR");
  const extensionOrigin = readEnvironment("NATIVE_EXTENSION_ORIGIN");
  if (
    !dataDirectory ||
    !extensionOrigin ||
    !/^chrome-extension:\/\/[a-p]{32}$/.test(extensionOrigin)
  )
    throw new Error("Managed daemon configuration is invalid.");

  // The supervisor replaces a daemon stuck inside one phase, so a cold start that keeps
  // moving is never mistaken for a hang.
  const phase = (name: string) => writeReply(`GRAFT_DAEMON_PHASE ${name}\n`);
  phase("lock");
  // A newer build asking to take over ends the supervisor loop below, which shuts down cleanly.
  let yielded = false;
  let stopInput: (() => void) | undefined;
  const unlock = await acquireCoreLock(dataDirectory, {
    onYield: () => {
      yielded = true;
      stopInput?.();
    },
  });
  let runtime: ReturnType<typeof createProductionRuntime> | undefined;
  let transport: Awaited<ReturnType<typeof startNativeTransport>> | undefined;
  let coreTransport: Awaited<ReturnType<typeof startCoreTransport>> | undefined;
  let input: ReturnType<typeof createInterface> | undefined;
  let stopWakeReset: () => void = () => undefined;
  try {
    phase("runtime");
    runtime = createProductionRuntime(dataDirectory);
    phase("initialize");
    await runtime.ready;
    phase("native");
    transport = await startNativeTransport(extensionOrigin, runtime.browserControl);
    phase("core");
    coreTransport = await startManagedCore(dataDirectory, runtime);
    stopWakeReset = startWakeGuard(runtime, coreTransport);
    phase("ready");
    writeReply("GRAFT_DAEMON_READY\n");
    input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    stopInput = () => input?.close();
    if (yielded) input.close();
    for await (const line of input) {
      if (line === "shutdown") break;
      writeReply(`${await handleSupervisorLine(line, transport, runtime.browserControl)}\n`);
    }
  } finally {
    input?.close();
    try {
      stopWakeReset();
      await stopSharedDispatcherGuard();
      await coreTransport?.close();
      await transport?.close();
      await runtime?.close();
    } finally {
      await unlock();
    }
  }
}

async function startManagedCore(
  dataDirectory: string,
  runtime: ReturnType<typeof createProductionRuntime>,
): Promise<Awaited<ReturnType<typeof startCoreTransport>>> {
  const remote = await resolveRemoteListenConfig(parseRemoteEnv(process.env), {
    dataDir: dataDirectory,
  });
  return startCoreTransport(dataDirectory, runtime, runtime.activity, remote ? { remote } : {});
}

function startWakeGuard(
  runtime: ReturnType<typeof createProductionRuntime>,
  core: Awaited<ReturnType<typeof startCoreTransport>>,
): () => void {
  const guard = sharedDispatcherGuard();
  const stop = guard.subscribe(() => {
    resetDaemonConnections(runtime, core);
  });
  guard.start();
  return stop;
}

async function handleSupervisorLine(
  line: string,
  transport: Awaited<ReturnType<typeof startNativeTransport>>,
  browser: BrowserControlService,
): Promise<string> {
  if (isSupervisorHealthLine(line)) return supervisorHealthLine(await browser.pingHealth());
  try {
    if (line.length > 32768) throw new Error("oversized supervisor line");
    const candidate = JSON.parse(Buffer.from(line, "base64").toString("utf8")) as unknown;
    const response = transport.handleBootstrapEnvelope(candidate);
    return Buffer.from(JSON.stringify(response), "utf8").toString("base64");
  } catch {
    const response = NativeBootstrapResponseSchema.parse({
      kind: "native.bootstrap.result",
      protocolVersion: SUPPORTED_PROTOCOL_VERSION,
      ok: false,
      code: "BOOTSTRAP_UNAVAILABLE",
      retryable: true,
      supportedProtocolVersion: SUPPORTED_PROTOCOL_VERSION,
    });
    return Buffer.from(JSON.stringify(response), "utf8").toString("base64");
  }
}

await main();
