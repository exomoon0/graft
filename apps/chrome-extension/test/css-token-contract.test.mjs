import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("shared UI styles reference defined Graft design tokens", async () => {
  const paths = [
    "../chat.css",
    "../home.css",
    "../sidepanel.css",
    "../pages.css",
    "../../../packages/ui/src/tokens.css",
  ];
  const styles = (
    await Promise.all(paths.map((path) => readFile(new URL(path, import.meta.url), "utf8")))
  ).join("\n");
  const defined = new Set([...styles.matchAll(/(--graft-[\w-]+)\s*:/g)].map((match) => match[1]));
  const used = new Set([...styles.matchAll(/var\((--graft-[\w-]+)/g)].map((match) => match[1]));
  assert.deepEqual(
    [...used].filter((name) => !defined.has(name)),
    [],
  );
});

test("light theme carries the panel shell across instead of pinning it dark", async () => {
  const tokens = await readFile(
    new URL("../../../packages/ui/src/tokens.css", import.meta.url),
    "utf8",
  );
  const light = tokens.slice(
    tokens.indexOf(':root[data-theme="light"],\n:root[data-theme="system"] {\n  --graft-shell:'),
  );
  assert.match(light, /--graft-shell: light-dark\(#f5f5f5, #141414\)/);
  assert.match(light, /--graft-island-bg: light-dark\(#ffffff, #141414\)/);
  assert.match(light, /--graft-island-text: light-dark\(#161616, #f3f3f1\)/);
  // The pinned dark values stay the dark branch, so dark mode is unchanged.
  assert.match(tokens, /--graft-shell: #141414;/);
  const sidepanel = await readFile(new URL("../sidepanel.css", import.meta.url), "utf8");
  assert.match(sidepanel, /\[data-theme="light"\][\s\S]*?color-scheme: light dark;/);
});
