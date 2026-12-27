/**
 * Prepares a stable release of one group of packages while the others stay on
 * the beta line. See "Cutting a stable release" in RELEASING.md.
 *
 * `changeset pre exit` moves every package to its stable version, and
 * `changeset version --ignore <package>` holds packages back. But Changesets
 * refuses a changeset that names both an ignored package and one that is not.
 * So this script splits such changesets first: one file for the group, one for
 * the rest, with the same text.
 *
 * Usage:
 *   node scripts/release-group.mjs <group>          # check only; exit 1 on a problem
 *   node scripts/release-group.mjs <group> --write  # also split the changesets
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateReleaseGate,
  findMissingCases,
  isStable,
  loadStatus,
} from "./release-gate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The groups, by name. A package may only depend on its own or an earlier group. */
export const GROUPS = {
  1: [
    "calendar",
    "cf-shims",
    "dpop",
    "esi",
    "host-meta",
    "http-signatures",
    "indieauth",
    "log",
    "mcp",
    "mf2",
    "microsub",
    "oauth",
    "rdf",
    "safe-fetch",
    "solid-oidc",
    "store",
    "wac",
    "webdav",
    "webfinger",
    "webmention",
  ].map((name) => `@dwk/${name}`),
  2: ["ldn", "remotestorage", "vc", "webauthn", "websub"].map(
    (name) => `@dwk/${name}`,
  ),
};

/** Every workspace package, private ones included, with its @dwk dependencies. */
export function loadManifests(root = ROOT) {
  const packages = join(root, "packages");
  return readdirSync(packages)
    .filter((dir) => existsSync(join(packages, dir, "package.json")))
    .map((dir) => {
      const manifest = JSON.parse(
        readFileSync(join(packages, dir, "package.json"), "utf8"),
      );
      return {
        dir,
        name: manifest.name,
        version: manifest.version,
        dependencies: Object.keys({
          ...manifest.dependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }).filter((name) => name.startsWith("@dwk/")),
      };
    });
}

/**
 * The packages that `changeset version` must hold back: the ones outside the
 * group that are not stable yet. Also what stops the group. A package of an
 * earlier group (`released`) counts as stable: after a routine beta it is at a
 * version such as `1.0.1-beta.0`, and this release takes it to `1.0.1`.
 */
export function planGroup({
  group,
  released = [],
  manifests,
  status,
  testsOf,
}) {
  const stable = ({ name, version }) =>
    isStable(version) || released.includes(name);
  const byName = new Map(manifests.map((pkg) => [pkg.name, pkg]));
  const problems = group
    .filter((name) => !byName.has(name))
    .map((name) => `${name} is not a package here.`);
  const members = group.flatMap((name) => byName.get(name) ?? []);
  for (const { name, dependencies } of members) {
    for (const dependency of dependencies) {
      const target = byName.get(dependency);
      if (group.includes(dependency) || (target && stable(target))) {
        continue;
      }
      problems.push(
        `${name} depends on ${dependency}, which is not in the group and is not stable.`,
      );
    }
  }
  problems.push(
    ...findMissingCases({ packages: members, status, testsOf }),
    ...evaluateReleaseGate({
      packages: members.map(({ name, version }) => ({
        name,
        version: isStable(version) ? version : "1.0.0",
      })),
      status,
    }),
  );
  const held = manifests
    .filter((pkg) => !group.includes(pkg.name) && !stable(pkg))
    .map(({ name }) => name)
    .sort();
  return { held, problems };
}

/**
 * Split one changeset into the part for held-back packages and the part for the
 * others. Returns null when it does not name both.
 */
export function splitChangeset(text, held) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/.exec(text);
  if (!match) return null;
  const [, header, body] = match;
  const lines = header.split(/\r?\n/).filter((line) => line.trim() !== "");
  const isHeld = (line) =>
    held.includes(line.replace(/^\s*["']?([^"':]+)["']?\s*:.*$/, "$1"));
  const heldLines = lines.filter(isHeld);
  const groupLines = lines.filter((line) => !isHeld(line));
  if (heldLines.length === 0 || groupLines.length === 0) return null;
  const join = (part) => `---\n${part.join("\n")}\n---${body}`;
  return { held: join(heldLines), group: join(groupLines) };
}

/** Split every changeset that names both kinds. Returns the files it changed. */
export function splitChangesets({ held, suffix, root = ROOT, write }) {
  const changed = [];
  for (const dir of [".changeset", ".changeset/pre"]) {
    const path = join(root, dir);
    if (!existsSync(path)) continue;
    for (const file of readdirSync(path)) {
      if (!file.endsWith(".md") || file === "README.md") continue;
      const parts = splitChangeset(
        readFileSync(join(path, file), "utf8"),
        held,
      );
      if (!parts) continue;
      changed.push(`${dir}/${file}`);
      if (!write) continue;
      const groupFile = file.replace(/\.md$/, `-${suffix}.md`);
      if (existsSync(join(path, groupFile))) {
        throw new Error(`${dir}/${groupFile} already exists.`);
      }
      writeFileSync(join(path, file), parts.held);
      writeFileSync(join(path, groupFile), parts.group);
    }
  }
  return changed;
}

function main([name, ...flags]) {
  const group = GROUPS[name];
  if (!group) {
    console.error(
      `Usage: release-group.mjs <${Object.keys(GROUPS).join("|")}> [--write]`,
    );
    return 2;
  }
  const { held, problems } = planGroup({
    group,
    released: Object.keys(GROUPS)
      .filter((other) => Number(other) < Number(name))
      .flatMap((other) => GROUPS[other]),
    manifests: loadManifests(),
    status: loadStatus(),
  });
  if (problems.length > 0) {
    console.log(`Group ${name} cannot be released yet:`);
    for (const problem of problems) console.log(`  ✗ ${problem}`);
    return 1;
  }
  const write = flags.includes("--write");
  const changed = splitChangesets({ held, suffix: `group-${name}`, write });
  console.log(`Group ${name}: ${group.length} packages pass the release gate.`);
  console.log(
    write
      ? `Split ${changed.length} changesets. Commit them, then run:`
      : `${changed.length} changesets name packages in and outside the group; run again with --write to split them. Then:`,
  );
  console.log("  pnpm changeset pre exit");
  console.log(
    `  pnpm changeset version ${held.map((pkg) => `--ignore ${pkg}`).join(" ")}`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
