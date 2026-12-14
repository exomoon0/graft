// `graft repl` runs browser code through the daemon with no model behind it: page.act /
// page.observe / page.extract answer NEEDS_MODEL, exactly as a plain browserkit CLI cell does.
// The slim daemon has no model host to pass in, so that honest answer is the only lane.
import assert from "node:assert/strict";
import test from "node:test";
import { cliCall } from "../dist/core-browser.js";

const PAGE = '[30] textbox "Email"\n[31] checkbox "I agree"';

test("a CLI cell with no model host keeps the honest NEEDS_MODEL answer", async () => {
  const call = cliCall("chat-cli", "/tmp/graft-cli-workspace");
  await assert.rejects(
    () =>
      call({
        locate: {
          instruction: "click Continue",
          url: "https://example.com/",
          page: PAGE,
          mode: "act",
        },
      }),
    /NEEDS_MODEL/,
  );
});
