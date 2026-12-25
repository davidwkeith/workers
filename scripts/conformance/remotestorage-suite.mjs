/**
 * Runs the remoteStorage API test suite
 * (https://github.com/remotestorage/api-test-suite) against
 * packages/conformance-target.
 *
 * The suite is a Ruby program that needs three access tokens for one account
 * with no data in it. This script gets the tokens from the target's
 * `POST /storage-tokens`, deletes what an earlier run left, and runs the suite
 * in a container, because it needs a version of Ruby that is no longer
 * supported. The container gets the tokens and nothing else.
 *
 * `run-suite.mjs remotestorage` calls it.
 */

import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "node:process";

export const REMOTESTORAGE_SUITE_COMMIT =
  "55cc9a2bebefef5816663005ad7ef2107b8b89df";

const IMAGE =
  "ruby:2.7.8-bullseye@sha256:2347de892e419c7160fc21dec721d5952736909f8c3fbb7f84cb4a07aaf9ce7d";
/** The only site that gets the admin token. */
export const REMOTESTORAGE_TARGET = "https://conformance.dwk.io";

async function getTokens(adminToken) {
  const response = await fetch(`${REMOTESTORAGE_TARGET}/storage-tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}` },
  });
  if (!response.ok) {
    throw new Error(`POST /storage-tokens gave ${response.status}`);
  }
  const config = await response.json();
  for (const name of ["token", "read_only_token", "root_token"]) {
    if (typeof config[name] !== "string") {
      throw new Error(`POST /storage-tokens gave no ${name}`);
    }
    if (env.GITHUB_ACTIONS) console.log(`::add-mask::${config[name]}`);
  }
  return config;
}

/** A header hash in the suite's output, without what Cloudflare adds to each answer. */
const withoutCloudflare = (headers) =>
  headers.replace(/:(?:date|cf_ray|report_to)=>"(?:\\.|[^"\\])*",? ?/g, "");

/**
 * The checks that cannot pass on Cloudflare, each with the only way it may
 * fail. packages/conformance-target/README.md gives the reasons. A test stops at
 * the check that fails, so `checkBodies` does the ones that come after it.
 */
const KNOWN_DIFFERENCES = [
  {
    tests: [
      "Requests::GET a JSON object works",
      "Requests::GET a JSON object while accepting compressed content works",
    ],
    // The draft asks for `no-cache`, and it is there.
    allows: (detail) =>
      /Expected: "no-cache"\s+Actual: "no-cache, no-transform"/.test(detail),
  },
  {
    tests: [
      "Requests::in a public folder::GET directory listing without a token doesn't expose if folder is empty",
    ],
    // Two answers must have the same headers, but `CF-Ray` is never the same.
    allows: (detail) => {
      const [, first, second] =
        /^\s*-(\{.*\})$\s*^\s*\+(\{.*\})$/m.exec(detail) ?? [];
      return (
        first !== undefined &&
        withoutCloudflare(first) === withoutCloudflare(second)
      );
    },
  },
];

/** Read the suite's output: the known differences, and all other failures. */
export function readFailures(output) {
  const known = [];
  const failed = [];
  let group = "";
  let current;
  const failures = [];
  for (const line of output.split("\n")) {
    const result = /^\s+test_\d+_(.*?)\s+(PASS|FAIL|ERROR|SKIP) \(/.exec(line);
    if (/^(?:OPTIONS|Requests)(?:::|$)/.test(line)) {
      group = line.trim();
      current = undefined;
    } else if (result) {
      current = undefined;
      if (result[2] === "PASS") continue;
      current = { name: `${group} ${result[1]}`, detail: "" };
      failures.push(current);
    } else if (current) {
      current.detail += `${line}\n`;
    }
  }
  for (const { name, detail } of failures) {
    const difference = KNOWN_DIFFERENCES.find(({ tests }) =>
      tests.includes(name),
    );
    (difference?.allows(detail) ? known : failed).push(name);
  }
  const summary =
    /^(\d+) tests, \d+ assertions, (\d+) failures, (\d+) errors, (\d+) skips$/m.exec(
      output,
    );
  const counted = summary
    ? summary.slice(2).reduce((sum, count) => sum + Number(count), 0)
    : undefined;
  if (counted !== failures.length || summary?.[1] === "0") {
    failed.push("(the suite did not finish, or its output was not understood)");
  }
  return { known, failed };
}

/** Delete every document under a folder. Gives how many there were. */
export async function emptyFolder(folder, token) {
  const headers = { authorization: `Bearer ${token}` };
  const listing = await fetch(folder, { headers });
  if (listing.status === 404) return 0;
  if (!listing.ok) throw new Error(`GET ${folder} gave ${listing.status}`);
  let deleted = 0;
  for (const name of Object.keys((await listing.json()).items ?? {})) {
    const url = folder + name.split("/").map(encodeURIComponent).join("/");
    if (name.endsWith("/")) {
      deleted += await emptyFolder(url, token);
      continue;
    }
    const response = await fetch(url, { method: "DELETE", headers });
    // Not even a 404: the listing says that the document is there.
    if (!response.ok) {
      throw new Error(`DELETE ${url} gave ${response.status}`);
    }
    deleted++;
  }
  return deleted;
}

/**
 * Check the bodies that the suite does not get to: of a JSON object, with and
 * without compressed content, and of the answers for a public folder with and
 * without documents. Gives the names of the checks that failed.
 */
export async function checkBodies({ storage_base_url, category, token }) {
  const authorization = `Bearer ${token}`;
  const failed = [];
  const name = `${category}/body-check.json`;
  const body = JSON.stringify({ text: "long enough to compress ".repeat(20) });

  for (const path of [name, `public/${name}`]) {
    const response = await fetch(`${storage_base_url}/${path}`, {
      method: "PUT",
      headers: { authorization, "content-type": "application/json" },
      body,
    });
    if (!response.ok) failed.push(`PUT ${path} gave ${response.status}`);
  }
  for (const encoding of ["identity", "gzip, deflate, br"]) {
    const response = await fetch(`${storage_base_url}/${name}`, {
      headers: { authorization, "accept-encoding": encoding },
    });
    if ((await response.text()) !== body) {
      failed.push(`the body of a JSON object (Accept-Encoding: ${encoding})`);
    }
  }
  const [full, empty] = await Promise.all(
    [`public/${category}/`, `public/${category}/none/`].map(async (path) =>
      (await fetch(`${storage_base_url}/${path}`)).text(),
    ),
  );
  if (full !== empty) {
    failed.push("the body for a public folder says if it has documents");
  }
  for (const path of [name, `public/${name}`]) {
    const response = await fetch(`${storage_base_url}/${path}`, {
      method: "DELETE",
      headers: { authorization },
    });
    if (!response.ok) failed.push(`DELETE ${path} gave ${response.status}`);
  }
  return failed;
}

/** Run the suite. Gives true when it passed. */
export async function runRemoteStorageSuite(directory, adminToken) {
  const config = await getTokens(adminToken);
  const leftover = await emptyFolder(
    `${config.storage_base_url}/`,
    config.root_token,
  );
  console.log(`Deleted ${leftover} document(s) of an earlier run.`);
  const configFile = join(directory, "config.yml");
  // JSON is YAML, and the answer has the names that the suite wants.
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  try {
    const { stdout, error } = spawnSync(
      "docker",
      [
        ...["run", "--rm"],
        ...["--volume", `${resolve(directory)}:/suite:ro`],
        ...["--workdir", "/suite"],
        ...["--env", "BUNDLE_FROZEN=true"],
        IMAGE,
        ...["sh", "-c", "bundle install --quiet && bundle exec rake test"],
      ],
      {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (error) throw error;
    console.log(stdout);
    const { known, failed } = readFailures(stdout);
    failed.push(...(await checkBodies(config)));
    for (const name of known) console.log(`known difference: ${name}`);
    for (const name of failed) console.log(`failing: ${name}`);
    console.log(
      failed.length === 0
        ? "\nremotestorage: passed, apart from the known differences above."
        : `\nremotestorage: ${failed.length} failing check(s).`,
    );
    return failed.length === 0;
  } finally {
    rmSync(configFile, { force: true });
  }
}
