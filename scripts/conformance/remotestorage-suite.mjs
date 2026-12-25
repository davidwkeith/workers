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
    if (!response.ok && response.status !== 404) {
      throw new Error(`DELETE ${url} gave ${response.status}`);
    }
    deleted++;
  }
  return deleted;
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
    const { status, error } = spawnSync(
      "docker",
      [
        ...["run", "--rm"],
        ...["--volume", `${resolve(directory)}:/suite:ro`],
        ...["--workdir", "/suite"],
        ...["--env", "BUNDLE_FROZEN=true"],
        IMAGE,
        ...["sh", "-c", "bundle install --quiet && bundle exec rake test"],
      ],
      { stdio: "inherit" },
    );
    if (error) throw error;
    return status === 0;
  } finally {
    rmSync(configFile, { force: true });
  }
}
