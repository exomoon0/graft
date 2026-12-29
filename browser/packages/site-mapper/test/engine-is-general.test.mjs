import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// Static engine_is_general gate: site-mapper/src/runtime/ must never hardcode
// consumer site domains or site-specific branching.
const FORBIDDEN_SITE_DOMAINS = [
  "github.com",
  "twitter.com",
  "x.com",
  "linkedin.com",
  "amazon.com",
  "reddit.com",
  "youtube.com",
  "instagram.com",
  "facebook.com",
];

test("engine_is_general: site-mapper runtime has no hardcoded site-domain branching", () => {
  const runtimeDir = new URL("../src/runtime", import.meta.url);
  const files = readdirSync(runtimeDir).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length > 0, "expected runtime TypeScript files");
  const hits = [];
  for (const file of files) {
    const text = readFileSync(join(runtimeDir.pathname, file), "utf8");
    const codeLines = text.split("\n").filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
    });
    const body = codeLines.join("\n").toLowerCase();
    for (const domain of FORBIDDEN_SITE_DOMAINS) {
      if (body.includes(domain)) {
        hits.push(`${file}: ${domain}`);
      }
    }
  }
  assert.deepEqual(hits, [], `hardcoded site domains found in runtime/: ${hits.join(", ")}`);
});
