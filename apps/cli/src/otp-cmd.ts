import { flag, has, type Args } from "browserkit/dist/args.js";
import { readSecret } from "./secret-input.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";

// graft otp: Fast OTP. A one-time code or a magic link the site just sent is read from the user's
// own signed-in webmail tab (Gmail, Outlook, Proton) or Google Messages for web, and goes straight
// into the page. Nothing is connected or stored (no IMAP, no OAuth, no mailbox password), and the
// code or link is never printed: the answer says only whether it worked and where it came from.
// The opt-in local `graft otp fetch --imap` helper is separate: read-only EXAMINE/BODY.PEEK
// against a mailbox the caller names, with the password only from env or stdin, never stored.

const SECONDS = 90;

/** The browser_code cell for one action on one tab: only the outcome comes back. */
export function otpCell(action: "fill" | "link", tabId: number, waitMs: number): string {
  const call = action === "fill" ? "fillCode" : "openVerifyLink";
  return `(async () => {
  await bu.use(${JSON.stringify(tabId)});
  return await bu.${call}({ waitMs: ${JSON.stringify(waitMs)} });
})()`;
}

const ACTIVE_TAB = `(async () => (await browser.activeTab())?.id ?? null)()`;

type OtpAction = "fill" | "link" | "fetch";
type OtpResult = { filled?: boolean; opened?: boolean; from?: string; reason?: string } | undefined;

function actionOf(args: Args): OtpAction {
  const action = args.positional[0];
  if (action !== "fill" && action !== "link" && action !== "fetch")
    throw new Error(
      "Usage: graft otp fill|link [--tab <id>] [--wait <seconds>] [--json] | graft otp fetch --imap [--json]",
    );
  return action;
}

function optionalFlag(args: Args, name: string): string | undefined {
  if (!has(args, name)) return undefined;
  const value = args.flags[name];
  if (typeof value !== "string") throw new Error(`--${name} needs a value.`);
  return value;
}

// eslint-disable-next-line complexity -- one branch per optional IMAP CLI flag
async function fetchImapOtp(args: Args): Promise<number> {
  if (has(args, "password"))
    throw new Error(
      "IMAP credentials are read from GRAFT_IMAP_PASSWORD (or --stdin) only; --password is not accepted.",
    );
  if (!has(args, "imap"))
    throw new Error(
      "Usage: graft otp fetch --imap [--host <host>] [--user <user>] [--from <text>] [--subject <text>] [--window <seconds>] [--timeout <ms>] [--json]",
    );
  const host = optionalFlag(args, "host") ?? process.env.GRAFT_IMAP_HOST ?? "";
  const user = optionalFlag(args, "user") ?? process.env.GRAFT_IMAP_USER ?? "";
  const password = has(args, "stdin")
    ? await readSecret("IMAP password: ")
    : (process.env.GRAFT_IMAP_PASSWORD ?? "");
  const port =
    optionalFlag(args, "port") !== undefined ? Number(optionalFlag(args, "port")) : undefined;
  const windowSeconds =
    optionalFlag(args, "window") !== undefined ? Number(optionalFlag(args, "window")) : undefined;
  const timeoutRaw = optionalFlag(args, "timeout");
  const timeoutMs = timeoutRaw !== undefined ? Math.min(Number(timeoutRaw), 30_000) : undefined;
  const from = optionalFlag(args, "from");
  const subject = optionalFlag(args, "subject");
  const mailbox = optionalFlag(args, "mailbox");
  const { fetchOtpViaImap } = await import("@graft/utilities");
  const result = await fetchOtpViaImap({
    host,
    user,
    password,
    ...(port !== undefined ? { port } : {}),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(mailbox !== undefined ? { mailbox } : {}),
  });
  if (has(args, "json")) process.stdout.write(JSON.stringify(result) + "\n");
  else if (result.found)
    process.stdout.write(
      `${result.code}\n(from ${result.from ?? "unknown sender"}${result.timestamp ? `, ${result.timestamp}` : ""})\n`,
    );
  else process.stdout.write("No matching one-time code was found in the mailbox window.\n");
  return result.found ? 0 : 1;
}

async function tabFor(host: DaemonHost, args: Args): Promise<number> {
  const given = flag(args, "tab");
  const tabId = given
    ? Number(given)
    : Number(await host.runInBrowser(ACTIVE_TAB, { session: "otp" }));
  if (!Number.isInteger(tabId) || tabId <= 0)
    throw new Error("No tab to use: open the site's code or sign-up page, or pass --tab <id>.");
  return tabId;
}

function waitSeconds(args: Args): number {
  const value = Number(flag(args, "wait") ?? SECONDS) || SECONDS;
  return Math.min(Math.max(value, 5), 300);
}

/** Whether the action did its job, then the one line the user (or the model) reads. */
function outcome(action: OtpAction, result: OtpResult): { ok: boolean; line: string } {
  if (action === "fill")
    return result?.filled === true
      ? {
          ok: true,
          line: `Filled the code from ${result.from ?? "your webmail"} and submitted it.`,
        }
      : { ok: false, line: `Nothing arrived (${result?.reason ?? "no answer"}).` };
  return result?.opened === true
    ? { ok: true, line: "Opened the verification link in the tab." }
    : { ok: false, line: `No link to open (${result?.reason ?? "no answer"}).` };
}

async function otp(host: DaemonHost, args: Args): Promise<number> {
  const action = actionOf(args);
  if (action === "fetch") return fetchImapOtp(args);
  const tabId = await tabFor(host, args);
  const seconds = waitSeconds(args);
  const result = (await host.runInBrowser(otpCell(action, tabId, seconds * 1000), {
    session: "otp",
    timeoutMs: (seconds + 30) * 1000,
  })) as OtpResult;
  const { ok, line } = outcome(action, result);
  if (has(args, "json")) process.stdout.write(JSON.stringify(result ?? {}) + "\n");
  else if (ok) process.stdout.write(`${line}\n`);
  else process.stdout.write(`${line} Keep your webmail signed in in Chrome, then try again.\n`);
  return ok ? 0 : 1;
}

export function otpCommand(host: DaemonHost): Command {
  return {
    name: "otp",
    group: "Graft",
    summary: "Fast OTP: fill a sign-in code or open a magic link from your signed-in webmail",
    help: `Usage: graft otp fill [--tab <id>] [--wait <seconds>] [--json]
       graft otp link [--tab <id>] [--wait <seconds>] [--json]
       graft otp fetch --imap [--host <host>] [--user <user>] [--from <text>] [--subject <text>]
         [--window <seconds>] [--timeout <ms>] [--json]

fill waits for the one-time code the site just sent, reads it from your own signed-in webmail tab
in Chrome (Gmail, Outlook or Proton) or Google Messages for web, types it into the page's code
field and submits it. link opens the verification link the site just mailed, from the site's own
domain, in the tab. The tab is the active one unless --tab names it; --wait defaults to 90 s.

By default Graft connects no mailbox and stores nothing: no IMAP, no OAuth, no passwords. Only
mail from the site in the tab is read, payment and transfer codes are skipped, and the code or link
is never printed: you see whether it worked and where it came from.

Optional local IMAP helper (opt-in, never the default): graft otp fetch --imap reads only with
IMAP EXAMINE and BODY.PEEK (mail is never marked seen or changed), has a bounded timeout/window,
and takes the password only from GRAFT_IMAP_PASSWORD or --stdin. Credentials are never stored,
logged or printed; host/user can come from GRAFT_IMAP_HOST/GRAFT_IMAP_USER or --host/--user.`,
    run: (args) => otp(host, args),
  };
}
