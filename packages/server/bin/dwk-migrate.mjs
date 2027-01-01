#!/usr/bin/env node
// The `dwk-migrate` executable: mechanical local ↔ central data migration.
//   dwk-migrate to-central ./dwk.migrate.js [--data-dir ./data]
//   dwk-migrate to-local   ./dwk.migrate.js [--data-dir ./data]
// See `@dwk/server` README "Local ↔ central migration" + spec/scale-out.md §13.
import { main } from "../dist/migrate.js";

const write = (level) => (event, fields) =>
  console[level](
    `dwk-migrate ${event}${fields ? ` ${JSON.stringify(fields)}` : ""}`,
  );

const logger = {
  debug: () => {},
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};

main({ logger }).catch((err) => {
  console.error(
    `dwk-migrate: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
