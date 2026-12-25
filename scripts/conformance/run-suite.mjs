/**
 * Conformance-suite dispatcher (issue #12).
 *
 * The hosted conformance suites (micropub.rocks, webmention.rocks, the Solid
 * conformance suites) exercise a *deployed, publicly reachable* endpoint and,
 * for the receiver/sender cases, must call back into it. They therefore cannot
 * run against an in-process Miniflare worker the way the unit/integration tests
 * do — they need a real target URL.
 *
 * This script is the single seam where CI (or a developer) points a suite at a
 * deployed Worker. Given `--target <url>` it runs the suite's documented
 * tooling; without a target it prints the procedure and exits 0 so the
 * conformance workflow stays green on ordinary pushes while still documenting
 * exactly what a release requires. Results are recorded by hand (or by a
 * follow-up job) into conformance/status.json, which the release gate reads.
 *
 * Usage:
 *   node scripts/conformance/run-suite.mjs <standard> [--target <url>]
 *   <standard> ∈ micropub | webmention | solid | webdav | activitypub |
 *                remotestorage | ldn
 *
 * `webdav` and `activitypub` are special: litmus and the Fedify interop peer
 * are real tooling this dispatcher can actually drive, so when a `--target`
 * (and, for `activitypub`, a `--peer-url`) is supplied it runs them and exits
 * with their status, rather than only printing the procedure. So are
 * `remotestorage` and `ldn`, with a checkout of the suite in `--suite-dir`.
 */

import { spawnSync } from "node:child_process";
import { argv, env, exit, stdout, stderr } from "node:process";
import { runInterop, ALL_CASES as FEDIFY_CASES } from "./fedify-peer.mjs";
import { LDN_SUITE_COMMIT, runLdnSuite } from "./ldn-suite.mjs";
import {
  REMOTESTORAGE_SUITE_COMMIT,
  REMOTESTORAGE_TARGET,
  runRemoteStorageSuite,
} from "./remotestorage-suite.mjs";

/** @type {Record<string, { package: string, suites: string[], docs: string, howto: string[], defaultTargetId?: string }>} */
const SUITES = {
  micropub: {
    package: "@dwk/micropub",
    suites: ["micropub.rocks"],
    docs: "https://micropub.rocks/",
    howto: [
      "1. Deploy a Worker mounting createMicropub() and obtain a valid",
      "   IndieAuth access token for the test identity.",
      "2. Run the micropub.rocks server tests against the deployed Micropub",
      "   endpoint URL (set via --target or the MICROPUB_TARGET env var).",
      "3. Publish the result to https://micropub.net/implementation-reports/",
      '   and set conformance/status.json -> "@dwk/micropub" suite to',
      '   "passing" with the report URL.',
    ],
  },
  webmention: {
    package: "@dwk/webmention",
    suites: ["webmention.rocks/receiver", "webmention.rocks/sender"],
    docs: "https://webmention.rocks/",
    howto: [
      "1. Deploy a Worker mounting the Webmention receiver + sender.",
      "2. Receiver: submit the deployed receiver endpoint to the",
      "   webmention.rocks receiver tests; it will send test mentions and",
      "   verify your processing.",
      "3. Sender: point the sender at each webmention.rocks/test/N source and",
      "   confirm discovery + delivery for all cases.",
      '4. Record both suites as "passing" in conformance/status.json.',
    ],
  },
  solid: {
    package: "@dwk/solid-pod",
    suites: ["solid-conformance"],
    docs: "https://github.com/solid/conformance-test-harness",
    howto: [
      "1. Deploy a Worker mounting createSolidPod() with a per-pod Durable",
      "   Object, R2 blob bucket, and D1 GC database bound.",
      "2. Run the Solid conformance test harness (and real-client interop:",
      "   authenticated GET-through-WAC, PATCH with where/conflict/If-Match)",
      "   against the deployed pod base URL.",
      '3. Record "solid-conformance" as "passing" in conformance/status.json.',
    ],
  },
  webdav: {
    package: "@dwk/webdav",
    suites: ["litmus"],
    docs: "http://www.webdav.org/neon/litmus/",
    howto: [
      "1. Deploy a Worker mounting createSolidPodWebdav() (and",
      "   createSolidPodWebdavCredentials()) over a per-pod SolidPodObject, with",
      "   the R2 blob bucket and D1 GC database bound, reachable over HTTPS.",
      "2. Mint a read-write app password for the test WebID via the owner-gated",
      "   credentials endpoint; export it as WEBDAV_USERNAME / WEBDAV_PASSWORD.",
      "3. Run the litmus suite (basic, copymove, props, locks) against the mount:",
      "     litmus <target> $WEBDAV_USERNAME $WEBDAV_PASSWORD",
      "   This dispatcher runs litmus for you when --target and the credentials",
      "   are set; install litmus first (e.g. `apt-get install litmus`).",
      '4. Record "litmus" as "passing" in conformance/status.json with the run',
      "   date once green.",
    ],
  },
  activitypub: {
    package: "@dwk/activitypub",
    suites: ["activitypub-federation"],
    docs: "https://fedify.dev/",
    // Recorded under suites.activitypub-federation.targets.fedify, alongside
    // the manual "mastodon" target — see issue #246.
    defaultTargetId: "fedify",
    howto: [
      "1. Deploy a Worker mounting createActivityPub() with its per-actor",
      "   Durable Object bound, reachable over HTTPS.",
      "2. Expose this script's ephemeral Fedify peer publicly, e.g. a",
      "   Cloudflare Quick Tunnel (no account needed):",
      "     cloudflared tunnel --url http://localhost:8765",
      "   and pass that URL as --peer-url (only the read-only 'webfinger'",
      "   case can run without one; the rest need the target to deliver",
      "   back to the peer).",
      "3. Run:",
      "     node scripts/conformance/fedify-peer.mjs --target <actor-url> \\",
      "       --peer-url <tunnel-url> [--publish-trigger <url>] [--event <url>]",
      `   Cases: ${FEDIFY_CASES.join(", ")}. 'fanout' and 'rsvp' are reported`,
      "   skipped (not silently omitted) without --publish-trigger/--event.",
      '4. Record "activitypub-federation" -> targets -> "fedify" as "passing"',
      "   in conformance/status.json once every non-skipped case passes.",
    ],
  },
  remotestorage: {
    package: "@dwk/remotestorage",
    suites: ["remotestorage-api-test-suite"],
    docs: "https://github.com/remotestorage/api-test-suite",
    howto: [
      `1. Check out the suite at ${REMOTESTORAGE_SUITE_COMMIT}.`,
      "2. With Docker and CONFORMANCE_ADMIN_TOKEN, run this script with",
      `   --target ${REMOTESTORAGE_TARGET} --suite-dir <checkout>.`,
      "   It gets the access tokens, empties the test storage and runs the",
      "   suite. For another server, follow the suite's own README.",
      '3. Record "remotestorage-api-test-suite" as "passing" in',
      "   conformance/status.json with the run date and URL.",
    ],
  },
  ldn: {
    package: "@dwk/ldn",
    suites: ["ldn-test-suite"],
    docs: "https://github.com/csarven/ldn-tests",
    howto: [
      `1. Check out the suite at ${LDN_SUITE_COMMIT}.`,
      "2. Run this script with --target <inbox URL> --suite-dir <checkout>.",
      "   Everybody must be able to add to that inbox and read it, because the",
      "   suite cannot sign in.",
      '3. Record "ldn-test-suite" as "passing" in conformance/status.json with',
      "   the run date and URL.",
    ],
  },
};

/** Read a `--flag value` from `rest`, falling back to an env var. */
function flagOrEnv(rest, flag, envVar) {
  const i = rest.indexOf(flag);
  // Guard against an omitted value swallowing the next flag (`--username
  // --password p` must not read the username as "--password").
  const value = i !== -1 ? rest[i + 1] : undefined;
  if (value !== undefined && !value.startsWith("--")) return value;
  return env[envVar];
}

/**
 * Run the litmus WebDAV suite against a deployed mount and exit with its status.
 * Litmus takes Basic credentials on the command line (`litmus URL user pass`),
 * so they are passed as args — acceptable for a CI conformance run.
 */
function runLitmus(target, rest) {
  const username = flagOrEnv(rest, "--username", "WEBDAV_USERNAME");
  const password = flagOrEnv(rest, "--password", "WEBDAV_PASSWORD");
  if (!username || !password) {
    stderr.write(
      "litmus needs Basic credentials. Pass --username/--password or set\n" +
        "WEBDAV_USERNAME / WEBDAV_PASSWORD (mint an app password via the\n" +
        "owner-gated credentials endpoint).\n",
    );
    exit(2);
  }
  stdout.write(`Running litmus against ${target} ...\n\n`);
  // One wrapper invocation per test group (via the wrapper's `TESTS` env
  // seam) rather than one combined run: the stock wrapper stops at the first
  // group with any failure, which left `copymove`/`props`/`locks` entirely
  // unexercised whenever `basic` failed (issue #467). Its `-k` flag would
  // also keep going, but then the wrapper always exits 0 — running groups
  // separately keeps both full coverage and a truthful exit status.
  const groups = ["basic", "copymove", "props", "locks"];
  const failed = [];
  for (const group of groups) {
    stdout.write(`--- litmus group: ${group} ---\n`);
    // `--` ends option parsing in each group binary (the wrapper passes it
    // through), so a password that starts with "-" (base64url allows it) is
    // read as the password, not as an unknown flag (#446).
    const result = spawnSync("litmus", ["--", target, username, password], {
      stdio: "inherit",
      env: { ...env, TESTS: group },
    });
    if (result.error) {
      if (result.error.code === "ENOENT") {
        stderr.write(
          "\n`litmus` was not found on PATH. Install it (e.g. `apt-get install\n" +
            "litmus`, or build from http://www.webdav.org/neon/litmus/) and retry.\n",
        );
        exit(127);
      }
      stderr.write(`\nFailed to run litmus: ${result.error.message}\n`);
      exit(1);
    }
    if ((result.status ?? 1) !== 0) failed.push(group);
  }
  stdout.write(
    failed.length === 0
      ? "\nlitmus: every group passed.\n"
      : `\nlitmus: failing group(s): ${failed.join(", ")}\n`,
  );
  exit(failed.length === 0 ? 0 : 1);
}

/**
 * Run the Fedify interop peer against a deployed `@dwk/activitypub` actor and
 * exit with its status, mirroring `runLitmus`'s "real tooling, not just a
 * printed procedure" shape.
 */
async function runFedify(target, rest) {
  const peerUrl = flagOrEnv(rest, "--peer-url", "FEDIFY_PEER_URL");
  const portFlag = flagOrEnv(rest, "--port", "FEDIFY_PEER_PORT");
  const caseFlag = flagOrEnv(rest, "--case", "FEDIFY_CASES");
  const publishTrigger = flagOrEnv(
    rest,
    "--publish-trigger",
    "FEDIFY_PUBLISH_TRIGGER",
  );
  const event = flagOrEnv(rest, "--event", "FEDIFY_EVENT");
  // For the announce-unwrap (FEP-1b12 group relay) case: the target's owner
  // publish endpoint + bearer token, so the target can be made to follow the
  // peer's Group actor. The token is a secret — prefer the env var.
  const publishUrl = flagOrEnv(rest, "--publish-url", "FEDIFY_PUBLISH_URL");
  const publishToken = flagOrEnv(
    rest,
    "--publish-token",
    "FEDIFY_PUBLISH_TOKEN",
  );
  const cases = caseFlag
    ? caseFlag.split(",").map((s) => s.trim())
    : FEDIFY_CASES;

  const { results } = await runInterop({
    target,
    peerUrl,
    port: portFlag ? Number(portFlag) : undefined,
    cases,
    publishTrigger,
    publishUrl,
    publishToken,
    event,
  });

  stdout.write("\nResults:\n");
  let failed = false;
  for (const r of results) {
    stdout.write(
      `  ${r.status.padEnd(8)} ${r.case}${r.detail ? ` — ${r.detail}` : ""}\n`,
    );
    if (r.status === "failing") failed = true;
  }
  exit(failed ? 1 : 0);
}

/** The checkout of a suite that has no package of its own. */
function suiteDirectory(rest) {
  const directory = flagOrEnv(rest, "--suite-dir", "SUITE_DIR");
  if (!directory) {
    stderr.write("Pass --suite-dir, a checkout of the suite.\n");
    exit(2);
  }
  return directory;
}

async function main() {
  const [standard, ...rest] = argv.slice(2);
  if (!standard || !SUITES[standard]) {
    stderr.write(
      `Unknown or missing standard. Expected one of: ${Object.keys(SUITES).join(", ")}\n`,
    );
    exit(2);
  }

  const targetFlagIndex = rest.indexOf("--target");
  const target =
    targetFlagIndex !== -1
      ? rest[targetFlagIndex + 1]
      : env[`${standard.toUpperCase()}_TARGET`];

  // Which conformance column the result is recorded into: the primary Cloudflare
  // target, or the self-hosted Node host (a deployed @dwk/server instance).
  const targetIdFlagIndex = rest.indexOf("--target-id");
  const targetId =
    (targetIdFlagIndex !== -1 ? rest[targetIdFlagIndex + 1] : undefined) ||
    env.CONFORMANCE_TARGET_ID ||
    SUITES[standard].defaultTargetId ||
    "cloudflare";
  const column =
    targetId === "cloudflare"
      ? '"<suite>"'
      : `"<suite>" -> targets -> "${targetId}"`;

  const suite = SUITES[standard];
  stdout.write(`Conformance: ${suite.package} (${suite.suites.join(", ")})\n`);
  stdout.write(`Reference: ${suite.docs}\n`);
  stdout.write(
    `Recording column: ${targetId} (status.json suite ${column})\n\n`,
  );

  if (!target) {
    stdout.write(
      "No --target URL provided; nothing to run. Hosted conformance suites\n" +
        "require a deployed, publicly reachable Worker. Procedure:\n\n",
    );
    stdout.write(suite.howto.join("\n") + "\n");
    // No target is a documented no-op, not a failure: ordinary CI stays green.
    exit(0);
  }

  stdout.write(`Target: ${target}\n`);

  // litmus, the Fedify peer and the two suites with a checkout are real tooling
  // we can drive directly; the other suites are hosted web services this dispatcher only documents.
  if (standard === "webdav") {
    runLitmus(target, rest);
    return;
  }
  if (standard === "activitypub") {
    await runFedify(target, rest);
    return;
  }
  if (standard === "remotestorage") {
    // The script sends the admin token there, so no other target is possible.
    if (new URL(target).origin !== REMOTESTORAGE_TARGET) {
      stderr.write(`This suite runs only against ${REMOTESTORAGE_TARGET}.\n`);
      exit(2);
    }
    if (!env.CONFORMANCE_ADMIN_TOKEN) {
      stderr.write("Set CONFORMANCE_ADMIN_TOKEN.\n");
      exit(2);
    }
    const passed = await runRemoteStorageSuite(
      suiteDirectory(rest),
      env.CONFORMANCE_ADMIN_TOKEN,
    );
    exit(passed ? 0 : 1);
  }
  if (standard === "ldn") {
    exit((await runLdnSuite(suiteDirectory(rest), target)) ? 0 : 1);
  }

  stdout.write(
    "Running hosted conformance tooling against the target is performed by the\n" +
      "external suite. This dispatcher records the intent; wire the suite's\n" +
      "runner here once a deploy target is available in CI. Procedure:\n\n",
  );
  stdout.write(suite.howto.join("\n") + "\n");
  exit(0);
}

main().catch((error) => {
  stderr.write(`${error?.stack ?? error}\n`);
  exit(1);
});
