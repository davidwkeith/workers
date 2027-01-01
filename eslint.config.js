import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-bundle/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/.wrangler/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plain-ESM Node scripts run by `node`, not part of the TS build: CI/build
    // scripts, the `dwk-serve` bin, and the self-host config examples.
    files: ["**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        fetch: "readonly",
        Request: "readonly",
        Response: "readonly",
        Headers: "readonly",
        FormData: "readonly",
        File: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        crypto: "readonly",
        AbortSignal: "readonly",
      },
    },
  },
  {
    // Logs follow the console standard (spec/observability.md).
    files: ["**/*.ts", "**/*.mjs"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='console'][arguments.length>1]:not([arguments.0.type='Literal'])",
          message:
            "With more than one argument, console reads format specifiers in the first. Make it a string literal, and pass each value as its own argument.",
        },
        {
          selector:
            "CallExpression[callee.object.name='console'][arguments.length>1][arguments.0.value=/%/]",
          message:
            "Do not use format specifiers: a Tail Worker gets the arguments before the format step.",
        },
      ],
    },
  },
  {
    // A log of a package has a level. Scripts can print with `console.log`.
    files: ["packages/*/src/**/*.ts", "examples/*/src/**/*.ts"],
    rules: {
      "no-console": ["error", { allow: ["debug", "info", "warn", "error"] }],
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
);
