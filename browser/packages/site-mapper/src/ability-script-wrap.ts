// Page-script code as one callable (page, bu, inputs): an expression is already callable, a
// statement snippet runs in the wrapper body, and a lone named function declaration (what a
// recorded demonstration emits) is defined and then called with the caller's inputs instead
// of being left uncalled.

export function wrapPageScriptCode(code: string): string {
  if (/^\s*(async\s*)?\(/.test(code)) return code;
  const named = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/.exec(code);
  const params = named?.[2]?.trim() ?? "";
  const tail =
    named && (params === "" || params.startsWith("inputs"))
      ? `return await ${named[1]}(${params === "" ? "" : "inputs"});`
      : "return inputs;";
  return `async (page, bu, inputs) => { ${code}\n ${tail} }`;
}
