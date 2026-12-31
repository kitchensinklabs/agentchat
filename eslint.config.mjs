// Bug-catching rules only, no style rules. Import-free so `npm run lint` needs no install step.
const readonly = (names) => Object.fromEntries(names.map((name) => [name, "readonly"]));

// Lints the inline <script> blocks in HTML files, keeping their original line numbers.
const inlineScripts = {
  preprocess: (html) =>
    [...html.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/gi)].map((match, i) => ({
      text: "\n".repeat(html.slice(0, match.index + match[1].length).split("\n").length - 1) + match[2],
      filename: `${i}.js`,
    })),
  postprocess: (messages) => messages.flat(),
};

export default [
  { ignores: ["data/", "downloads/"] },
  { files: ["**/*.html"], processor: inlineScripts },
  {
    files: ["**/*.html/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: readonly([
        "Blob", "CSS", "DOMParser", "DecompressionStream", "EventSource", "FileReader", "Headers", "Response", "XMLHttpRequest", "alert",
        "atob", "cancelAnimationFrame", "confirm", "crypto", "document", "getComputedStyle", "history", "localStorage", "location",
        "navigator", "performance", "prompt", "requestAnimationFrame", "sessionStorage", "window",
      ]),
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: {
      globals: readonly([
        "AbortController", "AbortSignal", "Buffer", "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "clearInterval", "clearTimeout",
        "console", "fetch", "process", "setImmediate", "setInterval", "setTimeout",
      ]),
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none", ignoreRestSiblings: true }],
      "no-const-assign": "error",
      "no-dupe-args": "error",
      "no-dupe-class-members": "error",
      "no-dupe-else-if": "error",
      "no-dupe-keys": "error",
      "no-duplicate-case": "error",
      "no-self-assign": "error",
      "no-self-compare": "error",
      "no-unreachable": "error",
      "no-unsafe-finally": "error",
      "no-unsafe-negation": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
    },
  },
  {
    files: ["scripts/ci-browser-smoke.mjs"],
    languageOptions: { globals: readonly(["document", "window"]) },
  },
];
