// Piping a long-running command into `head` closes stdout early; Node then raises EPIPE
// on the next write, which by default crashes the process with a stack trace and a
// non-zero exit. For stream-shaped commands (`graft stream`, `graft sql`) a closed pipe
// is a normal, successful ending: the reader got what it asked for.

type ExitFn = () => never;

/** True when `error` is a broken-pipe write failure. */
export function isEpipeError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EPIPE"
  );
}

/**
 * Handles one stream error: an EPIPE exits 0 (the pipe reader is done; that is success),
 * anything else returns false so the caller can surface it normally.
 */
export function handleStreamError(error: unknown, exit: ExitFn = () => process.exit(0)): boolean {
  if (!isEpipeError(error)) return false;
  exit();
  return true;
}

interface ErrorSink {
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * Installs the EPIPE guard on a stdout-like stream for the duration of a command and
 * returns the disposer that removes it. Non-EPIPE errors are rethrown to the stream's
 * default handling by leaving them alone here (the listener only swallows EPIPE).
 */
export function installEpipeGuard(
  stream: ErrorSink = process.stdout,
  exit: ExitFn = () => process.exit(0),
): () => void {
  const onError = (error: Error): void => {
    if (isEpipeError(error)) exit();
  };
  stream.on("error", onError);
  return () => stream.removeListener("error", onError);
}

/**
 * The process-wide guard installed at CLI startup: piping ANY command into `head`/`jq`
 * (or a closed Windows pipe) ends it with exit 0 instead of a stack trace. Both streams
 * are guarded because Windows can surface EPIPE on stderr writes too. Returns a disposer.
 */
export function installGlobalEpipeGuard(exit: ExitFn = () => process.exit(0)): () => void {
  const disposeStdout = installEpipeGuard(process.stdout, exit);
  const disposeStderr = installEpipeGuard(process.stderr, exit);
  return () => {
    disposeStdout();
    disposeStderr();
  };
}
