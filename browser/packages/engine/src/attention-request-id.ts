// Deterministic HumanRequest id for an in-page bu.handoff start: the same formula the daemon's
// attention queue uses (clientInstanceId|tabId|startedAt), so bu.handoff({wait:false}) can return
// the exact requestId and /remote-view/requests/<id> link the /approvals row carries.
export async function attentionRequestId(
  clientInstanceId: string,
  tabId: number,
  startedAt: number,
): Promise<string> {
  const input = new TextEncoder().encode(`${clientInstanceId}|${tabId}|${startedAt}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return "w" + hex.slice(0, 20);
}
