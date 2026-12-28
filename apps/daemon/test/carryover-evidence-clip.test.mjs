import assert from "node:assert/strict";
import test from "node:test";
import { CarryoverObservedSchema } from "@graft/protocol";
import { clipEvidence, clipEvidenceList } from "../dist/site-account-observer.js";

test("clipEvidence and clipEvidenceList clamp strings to <= 200 chars and <= 20 items", () => {
  const short = "sign-in form observed";
  assert.equal(clipEvidence(short), short);

  const long = "isolation-unverified: " + "x".repeat(350);
  const clipped = clipEvidence(long);
  assert.equal(clipped.length, 200);
  assert.ok(clipped.endsWith("…"));

  const many = Array.from({ length: 25 }, (_, i) => `item-${i}-${"y".repeat(250)}`);
  const list = clipEvidenceList(many);
  assert.ok(list);
  assert.equal(list.length, 20);
  for (const item of list) assert.ok(item.length <= 200);

  const parsed = CarryoverObservedSchema.parse({
    signedIn: false,
    evidence: list,
  });
  assert.equal(parsed.evidence?.length, 20);
  assert.equal(clipEvidenceList(undefined), undefined);
  assert.equal(clipEvidenceList([]), undefined);
});
