import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GROUPS,
  loadManifests,
  planGroup,
  splitChangeset,
  splitChangesets,
} from "./release-group.mjs";

const passing = {
  suites: { suite: { status: "passing" } },
  integration: { status: "not-applicable" },
};
const manifest = (name, version, dependencies = []) => ({
  dir: name,
  name: `@dwk/${name}`,
  version,
  dependencies: dependencies.map((dependency) => `@dwk/${dependency}`),
});

test("planGroup holds back every beta package outside the group", () => {
  const plan = planGroup({
    group: ["@dwk/log"],
    manifests: [
      manifest("log", "1.0.0-beta.1"),
      manifest("micropub", "1.0.0-beta.9", ["log"]),
      manifest("dpop", "1.0.0"),
    ],
    status: { packages: { "@dwk/log": passing } },
  });
  assert.deepEqual(plan, { held: ["@dwk/micropub"], problems: [] });
});

test("planGroup refuses a dependency on a beta package outside the group", () => {
  const { problems } = planGroup({
    group: ["@dwk/esi", "@dwk/typo"],
    manifests: [
      manifest("esi", "1.0.0-beta.2", ["log", "dpop"]),
      manifest("log", "1.0.0-beta.1"),
      manifest("dpop", "1.0.0"),
    ],
    status: { packages: { "@dwk/esi": passing } },
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /@dwk\/typo is not a package/);
  assert.match(problems[1], /@dwk\/esi depends on @dwk\/log/);
});

test("planGroup counts a package of an earlier group as stable when it has a newer beta", () => {
  const plan = planGroup({
    group: ["@dwk/remotestorage"],
    released: ["@dwk/store"],
    manifests: [
      manifest("remotestorage", "1.0.0-beta.7", ["store"]),
      manifest("store", "1.0.2-beta.0"),
      manifest("solid-pod", "1.0.0-beta.9", ["store"]),
    ],
    status: { packages: { "@dwk/remotestorage": passing } },
  });
  assert.deepEqual(plan, { held: ["@dwk/solid-pod"], problems: [] });
});

test("planGroup applies the release gate to the group at 1.0.0", () => {
  const { problems } = planGroup({
    group: ["@dwk/log"],
    manifests: [manifest("log", "1.0.0-beta.1")],
    status: {
      packages: {
        "@dwk/log": { ...passing, suites: { suite: { status: "pending" } } },
      },
    },
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"suite" is "pending"/);
});

test("no package in a group depends on a package that is not in one yet", () => {
  const manifests = loadManifests();
  const earlier = new Set();
  for (const group of Object.values(GROUPS)) {
    for (const name of group) earlier.add(name);
    for (const pkg of manifests.filter(({ name }) => group.includes(name))) {
      for (const dependency of pkg.dependencies) {
        assert.ok(
          earlier.has(dependency),
          `${pkg.name} depends on ${dependency}`,
        );
      }
    }
  }
});

test("splitChangeset gives each kind of package its own changeset", () => {
  const text =
    '---\n"@dwk/log": minor\n"@dwk/vc": patch\n---\n\nSame text: "@dwk/vc".\n';
  assert.deepEqual(splitChangeset(text, ["@dwk/vc"]), {
    held: '---\n"@dwk/vc": patch\n---\n\nSame text: "@dwk/vc".\n',
    group: '---\n"@dwk/log": minor\n---\n\nSame text: "@dwk/vc".\n',
  });
  assert.equal(splitChangeset(text, []), null);
  assert.equal(splitChangeset(text, ["@dwk/log", "@dwk/vc"]), null);
  assert.equal(splitChangeset("no header", ["@dwk/vc"]), null);
});

test("splitChangesets splits pending and applied changesets, and only with write", () => {
  const root = mkdtempSync(join(tmpdir(), "release-group-test-"));
  try {
    mkdirSync(join(root, ".changeset", "pre"), { recursive: true });
    const mixed = '---\n"@dwk/log": major\n"@dwk/vc": major\n---\n\nBoth.\n';
    writeFileSync(join(root, ".changeset", "new.md"), mixed);
    writeFileSync(join(root, ".changeset", "pre", "old.md"), mixed);
    writeFileSync(join(root, ".changeset", "README.md"), mixed);
    const run = (write) =>
      splitChangesets({ held: ["@dwk/vc"], suffix: "group-1", root, write });
    const files = [".changeset/new.md", ".changeset/pre/old.md"];
    assert.deepEqual(run(false), files);
    assert.equal(existsSync(join(root, ".changeset", "new-group-1.md")), false);
    assert.deepEqual(run(true), files);
    assert.match(
      readFileSync(join(root, ".changeset", "pre", "old-group-1.md"), "utf8"),
      /^---\n"@dwk\/log": major\n---\n\nBoth\.\n$/,
    );
    // Nothing is left to split.
    assert.deepEqual(run(true), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
