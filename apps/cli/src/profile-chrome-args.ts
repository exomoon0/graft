import { requestedProxyRouting, persistedProxyRouting } from "./profile-proxy.js";
import { shouldUseNoSandbox } from "./profile-process.js";
import type { LaunchOptions, ManagedProfile } from "./profile-manager.js";

// Chrome launch arguments for a managed profile: the managed folder, debugging port, extension,
// headless/--no-sandbox rules, the loopback network-policy guard proxy (with --proxy-bypass-list
// so Chrome's implicit localhost bypass cannot skip it), or a stored PAC URL unchanged.

export function startPage(options: LaunchOptions): string {
  const url = options.startUrl?.trim();
  if (!url || url === "about:blank") return "about:blank";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`--url is not a URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error(`--url must be http(s): ${url}`);
  return parsed.href;
}

export async function chromeArgsFor(
  deps: { extensionDir: () => Promise<string | undefined> },
  entry: ManagedProfile,
  options: LaunchOptions,
): Promise<string[]> {
  const args = [
    `--user-data-dir=${entry.userDataDir}`,
    `--remote-debugging-port=${entry.port}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (options.loadExtension !== false) {
    const extension = await deps.extensionDir().catch(() => undefined);
    if (extension)
      args.push(`--load-extension=${extension}`, `--disable-extensions-except=${extension}`);
  }
  if (entry.locale) args.push(`--lang=${entry.locale}`);
  if (options.headless) args.push("--headless=new");
  // Rule: --no-sandbox is added ONLY on Linux, ONLY headless, and ONLY in a server
  // environment (root, CI, or GRAFT_CHROME_NO_SANDBOX set) where Chrome's sandbox
  // cannot run. Never on macOS/Windows, never headed.
  if (shouldUseNoSandbox(process.platform, Boolean(options.headless))) args.push("--no-sandbox");
  const routing = requestedProxyRouting(options) ?? persistedProxyRouting(entry);
  if (routing.proxyPacUrl || routing.proxyServer) {
    args.push("--webrtc-ip-handling-policy=disable_non_proxied_udp");
  }
  if (routing.proxyPacUrl) {
    // PAC routing runs inside Chrome directly; fixed --proxy-server launches chain through
    // the loopback guard proxy so policy is enforced before every outbound socket.
    args.push(`--proxy-pac-url=${routing.proxyPacUrl}`);
  } else {
    if (entry.guardProxyPort === undefined || !Number.isInteger(entry.guardProxyPort))
      throw new Error("The network policy guard proxy is not running for this profile.");
    args.push(`--proxy-server=http://127.0.0.1:${entry.guardProxyPort}`);
    // Disable Chrome's implicit localhost proxy bypass so loopback policy cannot be skipped.
    args.push("--proxy-bypass-list=<-loopback>");
  }
  args.push(startPage(options));
  return args;
}
