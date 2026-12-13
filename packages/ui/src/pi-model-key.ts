import type { ComposerModel } from "./chat-composer.js";
export function modelKey(model: Pick<ComposerModel, "provider" | "id">): string {
  return JSON.stringify([model.provider, model.id]);
}

/** A thinking level's display label: `xhigh` reads "Extra High", the rest title-case. */
export function effortLabel(value: string): string {
  if (value.toLowerCase() === "xhigh") return "Extra High";
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}
