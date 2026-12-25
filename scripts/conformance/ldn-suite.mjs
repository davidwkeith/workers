/**
 * Runs the receiver tests of the Linked Data Notifications suite
 * (https://github.com/csarven/ldn-tests) against a deployed inbox.
 *
 * The suite is a web page with a form. This script installs it, starts it on
 * localhost, sends the form as a person would, and reads the result that the
 * page holds for its "Send Report" button. Nothing is sent to the suite's
 * author.
 *
 * Each run adds two notifications to the inbox. `run-suite.mjs ldn` calls it.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { env } from "node:process";

export const LDN_SUITE_COMMIT = "e2a150dc18298c4252781965bcba53682c56535c";

/**
 * The suite has no lock file and takes some packages from the head of a git
 * branch. These are the commits of those branches, and npm must take all other
 * packages as they were on the day of the suite's last commit. The repository
 * that `rdf-parser-rdfa` takes `green-turtle` from is gone, so that one comes
 * from the fork of the suite's author. They are archives and not git URLs,
 * because npm installs a git package's own dependencies without the overrides.
 */
const commit = (repository, sha) =>
  `https://codeload.github.com/${repository}/tar.gz/${sha}`;
const PACKAGES_BEFORE = "2024-08-21";
const MAYKTSO = commit(
  "csarven/mayktso",
  "04cb7c10273df3a7324962041c3abd0cc5a18761",
);
const GIT_PACKAGES = {
  "green-turtle": commit(
    "csarven/green-turtle",
    "081ae1c39591e7502ac5f9c121253e18122d2a71",
  ),
  "rdf-parser-rdfa": commit(
    "rdf-ext/rdf-parser-rdfa",
    "6ba4614479ad17c2b969a1ed20f259702d3fcf24",
  ),
  "rdf-store-ldp": commit(
    "rdf-ext/rdf-store-ldp",
    "deaad5a1db280b697abb66ffcdef86aac8d509c4",
  ),
  "simplerdf-parse": commit(
    "nicola/simplerdf-parse",
    "143a806b3ffb448cf629e3a1c35581aa779c33c6",
  ),
};

const FORM_URL = "http://localhost:3000/receiver";
const VALID =
  '{ "@id": "http://example.net/note#foo", "http://schema.org/citation": { "@id": "http://example.org/article#results" } }';
const INVALID = "{ this is not JSON-LD";

/** The tests that the LDN specification says a receiver MUST pass. */
const REQUIRED = [
  "testReceiverPostResponse",
  "testReceiverPostCreated",
  "testReceiverPostLocation",
  "testReceiverPostLinkProfile",
  "testReceiverGetResponse",
  "testReceiverGetLDPContains",
  "testReceiverGetNotificationsJSONLD",
  "testReceiverGetNotificationsRDFSource",
];
const REJECTS = "testReceiverPostResponseConstraintsUnmet";

/** The text of a piece of HTML, on one line, for the log. */
const textOf = (html) =>
  html
    .split(/[<>]/)
    .filter((_, index) => index % 2 === 0)
    .join("")
    .replace(/\s+/g, " ");

/** The results in the page that the suite answers the form with. */
export function readResults(html) {
  const value = /name="test-report-value" value="([^"]+)"/.exec(html)?.[1];
  if (value === undefined) throw new Error("The suite gave no test report.");
  const { results } = JSON.parse(Buffer.from(value, "base64").toString());
  return Object.fromEntries(
    Object.entries(results)
      .filter(([, result]) => typeof result?.["earl:outcome"] === "string")
      .map(([id, result]) => [
        id,
        {
          outcome: result["earl:outcome"].replace("earl:", ""),
          info: textOf(result["earl:info"] ?? ""),
        },
      ]),
  );
}

/**
 * The names of the tests that did not pass. A MUST has to pass: "untested" and
 * "inapplicable" are not enough. An optional test only must not fail.
 */
export function failures(accepted, rejected) {
  const failed = REQUIRED.filter((id) => accepted[id]?.outcome !== "passed");
  for (const [id, { outcome }] of Object.entries(accepted)) {
    if (outcome === "failed" && !failed.includes(id)) failed.push(id);
  }
  if (rejected[REJECTS]?.outcome !== "passed") failed.push(REJECTS);
  return failed;
}

/** The suite and its packages need nothing else from the environment. */
const CLEAN_ENV = { PATH: env.PATH, HOME: env.HOME };

function npm(cwd, args) {
  const { status, error } = spawnSync("npm", args, {
    cwd,
    env: CLEAN_ENV,
    stdio: "inherit",
  });
  if (status !== 0) throw error ?? new Error(`npm ${args[0]} failed`);
}

function install(directory) {
  if (existsSync(join(directory, "node_modules", "mayktso"))) return;
  const overrides = Object.entries(GIT_PACKAGES).map(
    ([name, source]) => `overrides.${name}=${source}`,
  );
  npm(directory, [
    "pkg",
    "set",
    `dependencies.mayktso=${MAYKTSO}`,
    ...overrides,
  ]);
  npm(directory, [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-package-lock",
    `--before=${PACKAGES_BEFORE}`,
  ]);
}

async function submit(inbox, data, extra = {}) {
  const response = await fetch(FORM_URL, {
    method: "POST",
    body: new URLSearchParams({
      "test-receiver-url": inbox,
      "test-receiver-data": data,
      "test-implementation": "receiver",
      ...extra,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  return readResults(await response.text());
}

async function untilReady(child) {
  for (let tries = 0; tries < 60; tries++) {
    if (child.exitCode !== null) throw new Error("The suite did not start.");
    try {
      const response = await fetch(FORM_URL);
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("The suite did not start in 30 seconds.");
}

function print(title, results) {
  console.log(`\n${title}`);
  for (const [id, { outcome, info }] of Object.entries(results)) {
    const detail = info.length > 200 ? `${info.slice(0, 200)}…` : info;
    console.log(`  ${outcome.padEnd(13)} ${id}${detail ? `: ${detail}` : ""}`);
  }
}

/** Run the receiver tests. Gives true when they passed. */
export async function runLdnSuite(directory, inbox) {
  install(directory);
  const child = spawn("node", ["index.js"], {
    cwd: directory,
    env: CLEAN_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => (log += chunk));
  }
  try {
    await untilReady(child);
    // The suite adds a notification and reads the inbox at the same time. So
    // the first run fills an empty inbox, and the second one is the test.
    await submit(inbox, VALID);
    const accepted = await submit(inbox, VALID);
    const rejected = await submit(inbox, INVALID, {
      "test-receiver-reject": "on",
    });
    print("A valid notification:", accepted);
    print("A notification to reject:", { [REJECTS]: rejected[REJECTS] });
    const failed = failures(accepted, rejected);
    console.log(
      failed.length === 0
        ? "\nldn: every required test passed, and no optional test failed."
        : `\nldn: failing test(s): ${failed.join(", ")}`,
    );
    return failed.length === 0;
  } catch (error) {
    console.error(log.slice(-4000));
    throw error;
  } finally {
    child.kill();
  }
}
