// The esbuild bundle's entry: the baked composition + the host lifecycle, built
// into one file by `pnpm --filter @dwk/server bundle`. `cloudflare:workers` is
// aliased at build time, so the bundle needs no loader hook. (To run unbundled,
// prefer the `dwk-serve` bin pointed at `composition.mjs` as a config module.)
import { startServer } from "@dwk/server/cli";
import { loadDwkEnv } from "@dwk/server";
import composition from "./composition.mjs";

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

loadDwkEnv();
startServer(composition(), { logger }).catch((err) => {
  console.error(`dwk-serve: ${err?.message ?? String(err)}`);
  process.exit(1);
});
