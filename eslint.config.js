import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Logs follow the console standard (spec/observability.md).
const consoleArguments = [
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
];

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
    files: ["**/*.ts", "**/*.mjs"],
    rules: { "no-restricted-syntax": ["error", ...consoleArguments] },
  },
  {
    // A log of a package has a level, and its values are arguments. Scripts can
    // print with `console.log`, and commands write text lines.
    files: ["packages/*/src/**/*.ts", "examples/*/src/**/*.ts"],
    rules: {
      "no-console": ["error", { allow: ["debug", "info", "warn", "error"] }],
      // Repeats the rule above: a later block replaces its options.
      "no-restricted-syntax": [
        "error",
        ...consoleArguments,
        {
          selector:
            "CallExpression[callee.object.name='console'][arguments.length=1] > TemplateLiteral",
          message:
            "Do not put a value in the text of a log. Make the first argument a string literal, and pass each value as its own argument.",
        },
      ],
    },
  },
  {
    files: ["packages/**/*.ts", "packages/**/*.mjs"],
    rules: {
      "no-restricted-properties": [
        "error",
        ...["stdout", "stderr"].map((property) => ({
          object: "process",
          property,
          message: "Write a log with a method of console.",
        })),
      ],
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
