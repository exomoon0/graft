# Checked browser actions

Keep ordinary locator calls for low-latency input. Use a receipt when the next
step needs to know what the page did:

```js
const result = await page.actionReceipt(
  { kind: "click", target: { role: "button", name: "Save" } },
  { scope: "activeDialog", expect: { kind: "text", selector: "#status", contains: "Saved" } }
);
if (result.verification !== "satisfied") console.log(result.next);
```

The receipt separates input effect from the requested postcondition. A result
that was already true is `preexisting`, not proof that this action caused it.
A missing effect or timed-out check does not authorize repeating an input. The
receipt can include a compact semantic snapshot delta; pass `observe: false` to
skip it. The first observation, or the first one after navigation, may be a
fresh compact view rather than a delta.

The checked action supports click, fill, and named-key press. It uses a CSS
selector or existing ref, or an exact role and name inside one active modal.
An ambiguous active modal fails before input. Postconditions are visible,
hidden, text, or origin/path URL checks. For network assertions, keep using the
existing page network APIs with an explicit request/response match.

In `page.batch()`, add `before` or `after` per step with
`{ target: "#status", text: "Done" }` or `{ url: "/done" }`. The first failure
names its phase and the completed steps; it does not rerun them. The `chip`
action uses `{ target: "#tag", value: "alpha", chipSelector: ".current-chip" }`
to verify the visible chip after Enter. A batch that writes still needs a final
check or an explicitly requested observation.

Measure end-to-end wall time (median and p95), transport calls, observation
bytes and false confirmations before opting existing flows into receipts.

## Remote continuation journal

Remote tab handoffs reuse this receipt shape in the existing task journal and daemon receipt
ledger: `effect`, `outcome`, `verification`, `documentEpoch` and `next` are kept, page-text
deltas are dropped, and the last verified step plus any uncertain outcome are preserved after a
disconnect. A write with an uncertain outcome is never replayed blindly; inspect the
postcondition or ask the human first. See `docs/remote-continuation.md` and
`docs/execution-receipts.md` for the explicit Verified / Failed / Outcome unknown receipt
coverage matrix across CLI, SDK, MCP and watchers.
