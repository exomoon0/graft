// Physical key layout mappings for non-Latin scripts (Cyrillic and Greek)
// used as fallback when Input.insertText is rejected or physical key events are required.

export type KeyLayoutName = "cyrillic" | "greek";

export interface KeyLayoutEntry {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  shift?: boolean;
}

type KeySpec = readonly [code: string, vk: number];

const CYRILLIC_LOWER: Record<string, KeySpec> = {
  "\u0439": ["KeyQ", 81],
  "\u0446": ["KeyW", 87],
  "\u0443": ["KeyE", 69],
  "\u043a": ["KeyR", 82],
  "\u0435": ["KeyT", 84],
  "\u043d": ["KeyY", 89],
  "\u0433": ["KeyU", 85],
  "\u0448": ["KeyI", 73],
  "\u0449": ["KeyO", 79],
  "\u0437": ["KeyP", 80],
  "\u0445": ["BracketLeft", 219],
  "\u044a": ["BracketRight", 221],
  "\u0444": ["KeyA", 65],
  "\u044b": ["KeyS", 83],
  "\u0432": ["KeyD", 68],
  "\u0430": ["KeyF", 70],
  "\u043f": ["KeyG", 71],
  "\u0440": ["KeyH", 72],
  "\u043e": ["KeyJ", 74],
  "\u043b": ["KeyK", 75],
  "\u0434": ["KeyL", 76],
  "\u0436": ["Semicolon", 186],
  "\u044d": ["Quote", 222],
  "\u044f": ["KeyZ", 90],
  "\u0447": ["KeyX", 88],
  "\u0441": ["KeyC", 67],
  "\u043c": ["KeyV", 86],
  "\u0438": ["KeyB", 66],
  "\u0442": ["KeyN", 78],
  "\u044c": ["KeyM", 77],
  "\u0431": ["Comma", 188],
  "\u044e": ["Period", 190],
  "\u0451": ["Backquote", 192],
};

const GREEK_LOWER: Record<string, KeySpec> = {
  "\u03b1": ["KeyA", 65],
  "\u03b2": ["KeyB", 66],
  "\u03c8": ["KeyC", 67],
  "\u03b4": ["KeyD", 68],
  "\u03b5": ["KeyE", 69],
  "\u03c6": ["KeyF", 70],
  "\u03b3": ["KeyG", 71],
  "\u03b7": ["KeyH", 72],
  "\u03b9": ["KeyI", 73],
  "\u03be": ["KeyJ", 74],
  "\u03ba": ["KeyK", 75],
  "\u03bb": ["KeyL", 76],
  "\u03bc": ["KeyM", 77],
  "\u03bd": ["KeyN", 78],
  "\u03bf": ["KeyO", 79],
  "\u03c0": ["KeyP", 80],
  "\u03c1": ["KeyR", 82],
  "\u03c3": ["KeyS", 83],
  "\u03c2": ["KeyW", 87],
  "\u03c4": ["KeyT", 84],
  "\u03b8": ["KeyU", 85],
  "\u03c9": ["KeyV", 86],
  "\u03c7": ["KeyX", 88],
  "\u03c5": ["KeyY", 89],
  "\u03b6": ["KeyZ", 90],
};

export const KEY_LAYOUTS: Record<KeyLayoutName, Record<string, KeySpec>> = {
  cyrillic: CYRILLIC_LOWER,
  greek: GREEK_LOWER,
};

/** Resolve a Cyrillic or Greek character to its physical key code and Shift state. */
export function resolveKeyLayoutEntry(
  char: string,
  layout?: KeyLayoutName,
): KeyLayoutEntry | undefined {
  if (char.length !== 1) return undefined;
  const lower = char.toLowerCase();
  const isUpper = lower !== char;
  const tables: readonly KeyLayoutName[] = layout ? [layout] : ["cyrillic", "greek"];
  for (const name of tables) {
    const spec = KEY_LAYOUTS[name][lower];
    if (spec) {
      return {
        key: char,
        code: spec[0],
        windowsVirtualKeyCode: spec[1],
        ...(isUpper ? { shift: true } : {}),
      };
    }
  }
  return undefined;
}
