import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dev-dist/**",
      "**/native-dist/**",
      "**/node_modules/**",
      "**/.agent-footprint-*/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs}"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        structuredClone: "readonly",
        clearTimeout: "readonly",
        WebSocket: "readonly",
        URL: "readonly",
        chrome: "readonly",
        document: "readonly",
        fetch: "readonly",
        process: "readonly",
        setTimeout: "readonly",
      },
    },
    rules: {
      complexity: ["error", 12],
      "max-lines": ["error", { max: 800 }],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
      "no-warning-comments": ["error", { terms: ["TODO", "FIXME", "HACK"], location: "start" }],
    },
  },
  {
    // The daemon, CLI, native host and their packages (from core) keep their own function limit.
    files: [
      "apps/{daemon,cli,native-host}/**/*.{ts,tsx,mjs}",
      "packages/{domain,protocol,store,utilities}/**/*.{ts,tsx,mjs}",
    ],
    rules: {
      "max-lines-per-function": ["error", { max: 100, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
);
