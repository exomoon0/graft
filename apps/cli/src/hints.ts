// One-line, exact-command hints for the failures a multi-worker run hits first: a named profile
// that is not running, several profiles with none picked, a busy port, another debugger. Each
// hint is a single line naming the command to run; never a stack trace.

/** The hint for a cell/browser error, or undefined when the error already says what to do. */
export function browserHint(message: string): string | undefined {
  const named = /No connected browser is named "?([A-Za-z0-9_-]+)"?/.exec(message);
  if (named) return profileNotRunningHint(named[1] as string);
  const unknown = /UNKNOWN_BROWSER: no profile matches "([^"]+)"/.exec(message);
  if (unknown) return profileNotRunningHint(unknown[1] as string);
  if (/AMBIGUOUS_BROWSER|Multiple browser profiles are connected/.test(message))
    return "Pick one profile: graft browsers list, then retry with --browser <name>.";
  if (/CLAIM_CONFLICT/.test(message)) return undefined;
  if (/another debugger is already attached/i.test(message))
    return "Close DevTools or the other debugger on that tab, then retry.";
  if (/chrome-extension:\/\//i.test(message) && /frame|manager|menu/i.test(message))
    return "Close the password-manager menu on that tab, then retry.";
  if (/EADDRINUSE|port \d+ is (already )?in use/i.test(message))
    return "Stop the profile using that port (graft browsers list), or launch with --port <free-port>.";
  return undefined;
}

/** The exact next step when a different account/profile is needed but is not running. */
export function profileNotRunningHint(name: string): string {
  return `Start it first: graft browsers launch ${name}, then retry with --browser ${name}.`;
}

/** Appends the hint to a message once, keeping the result to the lines it already had plus one. */
export function withBrowserHint(message: string): string {
  const hint = browserHint(message);
  if (!hint || message.includes(hint)) return message;
  return `${message} ${hint}`;
}
