/**
 * Mastodon schema check: sends requests to `@dwk/mastodon-api` in this process
 * and compares each answer with the unofficial OpenAPI schema of the Mastodon
 * client API. It also compares the calls in that schema with
 * conformance/mastodon-client-api/calls.json, the list of what is not
 * supported. See conformance/mastodon-client-api/README.md.
 *
 * Usage (after `pnpm build`):
 *   node scripts/mastodon-schema/check.mjs           # exit 1 on a violation
 *   node scripts/mastodon-schema/check.mjs --report  # print the full table
 *   node scripts/mastodon-schema/check.mjs --write   # update calls.json first
 *   … --schema <file>                                # do not download
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { createD1Database } from "../../packages/cf-shims/dist/d1.js";
import { createR2Bucket } from "../../packages/cf-shims/dist/r2.js";
import { installTimingSafeEqual } from "../../packages/cf-shims/dist/timing-safe-equal.js";
import { createMastodonApi } from "../../packages/mastodon-api/dist/index.js";
import {
  checkDifferences,
  checkList,
  findProblems,
  prepareSchema,
  report,
  schemaCalls,
  updateList,
} from "./lib.mjs";
import {
  ANSWER_SCHEMAS,
  TEXT_ANSWERS,
  CONFIGS,
  ORIGIN,
  REMOTE_ACCOUNT_ID,
  SAMPLES,
  signIn,
} from "./samples.mjs";

const DIR = new URL("../../conformance/mastodon-client-api/", import.meta.url);
const CALLS = new URL("calls.json", DIR);

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));

/**
 * The schema at the pinned commit. It is downloaded and not committed here,
 * because the document gives its license as GFDL-1.3 (its text comes from
 * Mastodon's documentation). The hash makes sure that it is the same file.
 */
async function loadSchema(file) {
  const { url, sha256 } = readJson(new URL("schema-source.json", DIR));
  const bytes = file ? readFileSync(file) : await download(url);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== sha256) {
    throw new Error(
      `The schema has the hash ${actual}; schema-source.json has ${sha256}.`,
    );
  }
  return JSON.parse(bytes.toString("utf8"));
}

async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 4) {
        throw new Error(`Cannot download the schema from ${url}.`, {
          cause: error,
        });
      }
      await sleep(attempt * 2_000);
    }
  }
}

const REF = (name) => ({ $ref: `#/components/schemas/${name}` });

/** What the schema says about one answer, or null when it gives no shape. */
function answerSchema(known, status) {
  if (status < 300 && ANSWER_SCHEMAS[known.call]) {
    return ANSWER_SCHEMAS[known.call];
  }
  const response = known.responses[status];
  // Mastodon uses one error shape, also for a status that a call doesn't list.
  if (!response && status >= 400) return REF("Error");
  return response?.content?.["application/json"]?.schema ?? null;
}

/** A real path for a call with no sample. */
function probePath(call) {
  return call
    .slice(call.indexOf(" ") + 1)
    .replace(/\{(\w+)\}/g, (_, name, offset, path) =>
      name === "account_id" || path.startsWith("/api/v1/accounts/")
        ? REMOTE_ACCOUNT_ID
        : path.startsWith("/api/v1/statuses/")
          ? "100"
          : "1",
    );
}

/** @param files A directory for the pictures that the samples upload. */
async function run(document, files) {
  const calls = schemaCalls(document);
  const components = prepareSchema(document.components.schemas, true);
  const failures = [];
  const problems = new Map();
  const supported = new Map();
  const routed = new Set();
  let reportedVersion = "0.0.0";

  for (const [name, config] of Object.entries(CONFIGS)) {
    const env = {
      AUTH_DB: createD1Database(":memory:"),
      MEDIA: createR2Bucket(files),
    };
    // The router does not read the config before a route matches, so a read
    // shows that a route exists, also when the route then answers 404.
    let configReads = 0;
    const api = createMastodonApi(
      new Proxy(config, {
        get(target, key) {
          configReads += 1;
          return target[key];
        },
      }),
    );
    const request = (path, init) =>
      api(new Request(new URL(path, ORIGIN), init), env, {});

    const send = async (call, path, init) => {
      const response = await request(path, init);
      const { status } = response;
      const where = `${call} (${status}, ${name} configuration)`;
      const known = calls.get(call);
      if (!known) return { response };
      if (status >= 500) failures.push(`${where}: server error.`);
      const text = await response.clone().text();
      if (status < 300 && call in TEXT_ANSWERS) {
        if (text !== TEXT_ANSWERS[call]) {
          failures.push(`${where}: the answer is not "${TEXT_ANSWERS[call]}".`);
        }
        return { response };
      }
      const schema = prepareSchema(answerSchema(known, status));
      if (!schema) {
        // The schema gives no body for a redirect or an empty answer.
        if (status < 300 && text !== "") {
          failures.push(
            `${where}: the schema gives no shape for this answer. Add one to ANSWER_SCHEMAS in samples.mjs.`,
          );
        }
        return { response };
      }
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("application/json")) {
        failures.push(`${where}: the content type is "${type}", not JSON.`);
        return { response };
      }
      const body = JSON.parse(text);
      for (const [problem, error] of findProblems(body, schema, components)) {
        if (!problems.has(problem)) problems.set(problem, { call, error });
      }
      return { response, body };
    };

    const tokens = await signIn(async (call, path, init) => {
      supported.set(call, { stub: false });
      const { response } = await send(call, path, init);
      if (response.status >= 400) {
        failures.push(`${call}: the login flow gets ${response.status}.`);
      }
      return response;
    });
    const withToken = (init, token) => ({
      ...init,
      headers: { ...init?.headers, authorization: `Bearer ${token}` },
    });

    const answers = {};
    for (const { call, path: from, init, fixed, needsConfig } of SAMPLES) {
      const path = typeof from === "function" ? from(answers) : from;
      const { response, body } = await send(
        call,
        path,
        withToken(init, tokens.owner),
      );
      if (needsConfig && name === "minimal") {
        if (response.status !== 404) {
          failures.push(
            `${call}: the sample gets ${response.status}, not 404, in the minimal configuration.`,
          );
        }
      } else if (!response.ok) {
        failures.push(`${call}: the sample gets ${response.status}, not 2xx.`);
      }
      answers[call] = body;
      const empty = Array.isArray(body) && body.length === 0;
      const stub = fixed === true || empty;
      // One answer with data is enough to show that a call is not a stub.
      supported.set(call, {
        stub: stub && (supported.get(call)?.stub ?? true),
      });
      if (call === "GET /api/v2/instance") {
        reportedVersion = /^\d+\.\d+\.\d+/.exec(body?.version)?.[0] ?? "0.0.0";
      }
      // The answers to an app with no user, and to a request with no token.
      await send(call, path, withToken(init, tokens.application));
      await send(call, path, init);
    }

    for (const call of calls.keys()) {
      if (supported.has(call)) continue;
      configReads = 0;
      const { status } = await request(
        probePath(call),
        withToken({ method: call.split(" ")[0] }, tokens.owner),
      );
      if (status !== 404 || configReads > 0) routed.add(call);
    }
  }
  return { calls, failures, problems, supported, routed, reportedVersion };
}

const { values: options } = parseArgs({
  options: {
    report: { type: "boolean" },
    write: { type: "boolean" },
    schema: { type: "string" },
  },
});

installTimingSafeEqual();
const files = mkdtempSync(join(tmpdir(), "mastodon-schema-"));
const result = await run(await loadSchema(options.schema), files).finally(() =>
  rmSync(files, { recursive: true, force: true }),
);
const document = readJson(CALLS);
if (options.write) {
  document.calls = updateList({ ...result, list: document.calls });
  writeFileSync(CALLS, `${JSON.stringify(document, null, 2)}\n`);
}
const list = document.calls;
const differences = readJson(new URL("differences.json", DIR));

if (options.report) {
  console.log(report({ ...result, list, differences }));
}
const violations = [
  ...result.failures,
  ...checkDifferences({ ...result, differences }),
  ...checkList({ ...result, list }),
];
if (violations.length > 0) {
  console.error(
    `Mastodon schema check: ${violations.length} violation(s)\n\n${violations.map((line) => `- ${line}`).join("\n")}\n\nSee conformance/mastodon-client-api/README.md.`,
  );
  process.exitCode = 1;
} else {
  // On stderr, so that `--report > file` holds only the report.
  console.error("Mastodon schema check: passed.");
}
