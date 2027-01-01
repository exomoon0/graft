import type { LiveJoinLink, LiveJoinResult } from "./native-browser-join.js";

// Compares a fresh live join against a prior run's shapes. A source whose field set changed
// invalidates every link touching it (basis becomes "stale"), and the consumers fed by it
// (later sources keyed from it, and records) are diagnosed. Read-only and pure.
export function diagnoseLinkDrift(
  result: LiveJoinResult,
  priorShapes: Record<string, string[]>,
): {
  drifted: Array<{ source: string; added: string[]; removed: string[] }>;
  invalidatedLinks: Array<Omit<LiveJoinLink, "basis"> & { basis: "stale"; reason: string }>;
  affectedConsumers: string[];
} {
  const drifted: Array<{ source: string; added: string[]; removed: string[] }> = [];
  for (const [source, prior] of Object.entries(priorShapes)) {
    const now = result.shapes[source];
    if (!now) continue;
    const added = now.filter((f) => !prior.includes(f));
    const removed = prior.filter((f) => !now.includes(f));
    if (added.length || removed.length) drifted.push({ source, added, removed });
  }
  const bad = new Set(drifted.map((d) => d.source));
  // Propagate drift downstream along producer -> consumer links so transitive consumers are diagnosed.
  const affected = new Set(bad);
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of result.records) {
      for (const link of record.links) {
        if (affected.has(link.from) && !affected.has(link.to)) {
          affected.add(link.to);
          grew = true;
        }
      }
    }
  }
  const seen = new Set<string>();
  const invalidatedLinks: Array<Omit<LiveJoinLink, "basis"> & { basis: "stale"; reason: string }> =
    [];
  const consumers = new Set<string>();
  for (const record of result.records) {
    for (const link of record.links) {
      if (!affected.has(link.from) && !affected.has(link.to)) continue;
      const id = link.from + "." + link.fromField + ">" + link.to + "." + link.toField;
      consumers.add(link.to);
      if (seen.has(id)) continue;
      seen.add(id);
      const cause = bad.has(link.from) ? link.from : bad.has(link.to) ? link.to : link.from;
      invalidatedLinks.push({
        ...link,
        basis: "stale",
        reason: bad.has(cause)
          ? "shape of '" + cause + "' drifted"
          : "upstream shape of '" + cause + "' drifted",
      });
    }
  }
  return { drifted, invalidatedLinks, affectedConsumers: [...consumers] };
}
