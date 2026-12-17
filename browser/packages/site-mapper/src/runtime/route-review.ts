import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { siteDir } from "../registry.js";
import type { SiteModel } from "../types.js";

const reviewed = new WeakMap<SiteModel, Promise<Set<string>>>();

async function reviewRoutes(model: SiteModel): Promise<Set<string>> {
  try {
    const saved = JSON.parse(await readFile(join(siteDir(model.site), "health.json"), "utf8")) as {
      modelGeneratedAt?: string;
      results?: { id?: unknown; status?: unknown; requiresRouteReview?: unknown }[];
    };
    if (saved.modelGeneratedAt !== model.generatedAt || !Array.isArray(saved.results))
      return new Set();
    return new Set(
      saved.results
        .filter(
          (row) =>
            row &&
            typeof row.id === "string" &&
            (row.requiresRouteReview === true ||
              row.status === "stale" ||
              row.status === "origin-changed"),
        )
        .map((row) => String(row.id)),
    );
  } catch {
    return new Set();
  }
}

export async function assertRouteReady(model: SiteModel, id: string): Promise<void> {
  let pending = reviewed.get(model);
  if (!pending) {
    pending = reviewRoutes(model);
    reviewed.set(model, pending);
  }
  if ((await pending).has(id))
    throw new Error("MAPPED_ROUTE_REVIEW: revalidate " + id + " before replaying it");
}
