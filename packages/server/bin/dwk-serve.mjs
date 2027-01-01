#!/usr/bin/env node
// The `dwk-serve` executable: boot a host from a composition-root config module.
//   dwk-serve [./config.js] [--port 3000] [--host 0.0.0.0]
// See `@dwk/server` README + spec/self-hosting.md §10. On Node 22 `node:sqlite`
// prints an experimental warning; Node ≥ 24 runs it flag-free.
import { main } from "../dist/cli.js";

const write = (level) => (event, fields) =>
  console[level](
    `dwk-serve ${event}${fields ? ` ${JSON.stringify(fields)}` : ""}`,
  );

const logger = {
  debug: () => {},
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};

main({ logger }).catch((err) => {
  console.error(
    `dwk-serve: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
