/**
 * Release gate (issue #12).
 *
 * Conformance is a release gate, not a nice-to-have: a package MUST NOT be
 * published at a stable (>=1.0.0) version until it passes the conformance
 * suite(s) relevant to its standard and its integration lifecycle tests are
 * green. See spec/conformance-and-testing.md and conformance/README.md.
 *
 * This guard reads every workspace package's declared version and cross-checks
 * it against conformance/status.json. Any package whose version is stable
 * (major >= 1, no prerelease tag) while any of its conformance suites or its
 * integration lifecycle status is not "passing" is a violation, and the gate
 * exits non-zero so `pnpm release` (and CI) refuses to proceed.
 *
 * A target declared with `"gates": false` (the self-hosted Node host) is
 * information only: its rows are reported and never block an npm release.
 *
 * An integration row is "passing" because named tests pass in CI. So each case
 * in it is the exact title of a test, and `findMissingCases` refuses a row, at
 * any version, that names a test which is not there.
 *
 * Pure-data and importable: `evaluateReleaseGate` is unit-tested by
 * scripts/release-gate.test.mjs without spawning the CLI.
 *
 * Usage:
 *   node scripts/release-gate.mjs            # enforce; exit 1 on violation
 *   node scripts/release-gate.mjs --report   # print the status table only
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit, stdout } from "node:process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Parse a semver-ish version string. Returns null if it cannot be parsed.
 * @param {string} version
 */
export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(
    String(version),
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

/**
 * A version counts as "stable" (subject to the gate) when its major is >= 1 and
 * it carries no prerelease tag. 0.x and `-rc` style versions are exempt.
 * @param {string} version
 */
export function isStable(version) {
  const parsed = parseVersion(version);
  return parsed !== null && parsed.major >= 1 && parsed.prerelease === null;
}

/**
 * Read every workspace package's name + version from packages/*\/package.json.
 * @param {string} [root]
 * @returns {{ name: string, version: string, dir: string }[]}
 */
export function loadPackages(root = ROOT) {
  const packagesDir = join(root, "packages");
  const out = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(packagesDir, entry.name, "package.json");
    let raw;
    try {
      raw = readFileSync(manifestPath, "utf8");
    } catch {
      // No package.json at all in this directory — not a package, skip.
      continue;
    }
    // A package.json that *exists* but fails to parse (or isn't the object
    // shape npm requires) is a real repo defect, not an absent package: the
    // gate cannot verify that package's stability/conformance at all, so
    // silently skipping it would let a broken manifest dodge the release
    // gate entirely. Fail loudly instead.
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `release-gate: ${manifestPath} is not valid JSON: ${err.message}`,
        { cause: err },
      );
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error(`release-gate: ${manifestPath} is not a JSON object`);
    }
    if (manifest.private) continue;
    if (
      typeof manifest.name !== "string" ||
      typeof manifest.version !== "string"
    ) {
      throw new Error(
        `release-gate: ${manifestPath} is missing a string \`name\`/\`version\` (required for every non-private package)`,
      );
    }
    out.push({
      name: manifest.name,
      version: manifest.version,
      dir: entry.name,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Read conformance/status.json.
 * @param {string} [root]
 */
export function loadStatus(root = ROOT) {
  return JSON.parse(
    readFileSync(join(root, "conformance", "status.json"), "utf8"),
  );
}

/**
 * Evaluate the gate against a set of packages and the conformance status doc.
 * Returns a list of human-readable violation strings (empty == gate passes).
 *
 * @param {{ packages: { name: string, version: string }[], status: any }} input
 * @returns {string[]}
 */
export function evaluateReleaseGate({ packages, status }) {
  const violations = [];
  const gates = (target) => status.targets?.[target]?.gates !== false;
  for (const pkg of packages) {
    if (!isStable(pkg.version)) continue;

    const entry = status.packages?.[pkg.name];
    if (!entry) {
      violations.push(
        `${pkg.name}@${pkg.version} is stable but has no conformance/status.json entry.`,
      );
      continue;
    }

    // For stable packages, ensure there's at least one suite entry (passing or
    // not-applicable) when integration is not-applicable. An empty suites object
    // with not-applicable integration passes vacuously, allowing a stable release
    // with zero conformance evidence.
    const hasSuite = Object.keys(entry.suites ?? {}).length > 0;
    const integration = entry.integration?.status;
    if (!hasSuite && integration === "not-applicable") {
      violations.push(
        `${pkg.name}@${pkg.version}: stable package with no conformance suites and integration "not-applicable" — mark at least one suite as "not-applicable" to gate the release.`,
      );
    }

    for (const [suite, result] of Object.entries(entry.suites ?? {})) {
      const status = result?.status;
      if (status !== "passing" && status !== "not-applicable") {
        violations.push(
          `${pkg.name}@${pkg.version}: conformance suite "${suite}" is "${status}" (must be "passing").`,
        );
      }
      if (status === "not-applicable" && !result.reason) {
        violations.push(
          `${pkg.name}@${pkg.version}: conformance suite "${suite}" is "not-applicable" without a "reason".`,
        );
      }
      // Per-target results (e.g. a federation peer) gate too, unless the target
      // is declared as information only.
      for (const [target, tResult] of Object.entries(result?.targets ?? {})) {
        if (!gates(target)) continue;
        const tStatus = tResult?.status;
        if (tStatus !== "passing" && tStatus !== "not-applicable") {
          violations.push(
            `${pkg.name}@${pkg.version}: conformance suite "${suite}" on target "${target}" is "${tStatus}" (must be "passing").`,
          );
        }
      }
    }

    if (integration !== "passing" && integration !== "not-applicable") {
      violations.push(
        `${pkg.name}@${pkg.version}: integration lifecycle tests are "${integration}" (must be "passing").`,
      );
    }
    for (const [target, tResult] of Object.entries(
      entry.integration?.targets ?? {},
    )) {
      if (!gates(target)) continue;
      const tStatus = tResult?.status;
      if (tStatus !== "passing" && tStatus !== "not-applicable") {
        violations.push(
          `${pkg.name}@${pkg.version}: integration lifecycle tests on target "${target}" are "${tStatus}" (must be "passing").`,
        );
      }
    }
  }
  return violations;
}

/**
 * Read the source of the tests that can prove a package's integration cases:
 * its own, and those of the composed conformance target, which runs every
 * endpoint package in the Workers runtime.
 * @param {string} dir directory name under packages/
 * @param {string} [root]
 */
export function readTests(dir, root = ROOT) {
  return [dir, "conformance-target"]
    .map((name) => join(root, "packages", name, "src"))
    .filter((src) => existsSync(src))
    .flatMap((src) =>
      readdirSync(src)
        .filter((file) => file.endsWith(".test.ts"))
        .map((file) => readFileSync(join(src, file), "utf8")),
    )
    .join("\n");
}

/**
 * Find integration rows that claim "passing" without named tests as evidence.
 * Returns a list of human-readable violation strings.
 *
 * This reads the source, not a test report. It refuses `it.skip` and a line
 * comment, but it does not see a `describe.skip` or a block comment around a test.
 *
 * @param {{ packages: { name: string, dir: string }[], status: any, testsOf?: (dir: string) => string }} input
 * @returns {string[]}
 */
export function findMissingCases({ packages, status, testsOf = readTests }) {
  const violations = [];
  for (const pkg of packages) {
    const integration = status.packages?.[pkg.name]?.integration;
    if (integration?.status !== "passing") continue;
    const cases = integration.cases ?? [];
    if (cases.length === 0) {
      violations.push(
        `${pkg.name}: integration is "passing" but names no test in "cases".`,
      );
      continue;
    }
    const tests = testsOf(pkg.dir);
    for (const title of cases) {
      // The title as the first argument of it(...), on its line or the next.
      // it( must start the line, so that a commented-out test does not count.
      const call = new RegExp(
        `^[ \\t]*it\\(\\s*${escapeRegExp(JSON.stringify(title))}`,
        "m",
      );
      if (!call.test(tests)) {
        violations.push(
          `${pkg.name}: no test has the title "${title}", which its integration "cases" name.`,
        );
      }
    }
  }
  return violations;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Render a status table for every package (used by --report and on failure).
 * @param {{ packages: { name: string, version: string }[], status: any }} input
 */
export function renderReport({ packages, status }) {
  const lines = [];
  for (const pkg of packages) {
    const entry = status.packages?.[pkg.name];
    const gated = isStable(pkg.version) ? "GATED" : "exempt";
    const suites = entry
      ? Object.entries(entry.suites ?? {})
          .map(([name, r]) => `${name}=${r?.status ?? "unknown"}`)
          .join(", ") || "—"
      : "(no entry)";
    const integration = entry?.integration?.status ?? "(none)";
    const targets = entry?.integration?.targets ?? {};
    const targetsSummary = Object.entries(targets)
      .map(([target, r]) => ` ${target}:${r?.status ?? "unknown"}`)
      .join("");
    lines.push(
      `  ${pkg.name}@${pkg.version} [${gated}]  suites: ${suites}  integration: ${integration}${targetsSummary}`,
    );
  }
  return lines.join("\n");
}

function main() {
  const reportOnly = argv.includes("--report");
  const packages = loadPackages();
  const status = loadStatus();

  stdout.write("Release gate — conformance & integration status:\n");
  stdout.write(renderReport({ packages, status }) + "\n\n");

  if (reportOnly) {
    exit(0);
  }

  const violations = [
    ...findMissingCases({ packages, status }),
    ...evaluateReleaseGate({ packages, status }),
  ];
  if (violations.length > 0) {
    stdout.write("Release gate FAILED. Stable releases are blocked:\n");
    for (const v of violations) stdout.write(`  ✗ ${v}\n`);
    stdout.write(
      '\nUpdate conformance/status.json to "passing" only once the relevant\n' +
        "conformance suite(s) and integration lifecycle tests are green.\n",
    );
    exit(1);
  }

  stdout.write(
    "Release gate passed: no stable package violates conformance.\n",
  );
  exit(0);
}

// Run only when invoked directly, not when imported by the test.
if (fileURLToPath(import.meta.url) === argv[1]) {
  main();
}
