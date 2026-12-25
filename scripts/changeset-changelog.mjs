/**
 * The changelog format of `changeset version`: the default one, but with the
 * right commit for a changeset that `release-group.mjs` split.
 *
 * Changesets cites the commit that added the changeset file. For the part that
 * goes to the group, that is the commit of the split, which a squash merge even
 * removes. So this module cites the commit that added the original file.
 */

import { execFileSync } from "node:child_process";

import defaultChangelog from "@changesets/cli/changelog";

/** The name before the split, or null for a changeset that was not split. */
export function originalName(id) {
  const match = /^(?:.*\/)?([^/]+)-group-[^-/]+$/.exec(id);
  return match ? match[1] : null;
}

/** The commit that first added a changeset to the repository. */
function commitThatAdded(name) {
  return execFileSync(
    "git",
    [
      "log",
      "--diff-filter=A",
      "--format=%H",
      "--",
      `.changeset/${name}.md`,
      `.changeset/pre/${name}.md`,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .at(-1);
}

/** The changeset with the commit of its original. */
export function withOriginalCommit(changeset, findCommit = commitThatAdded) {
  const name = originalName(changeset.id);
  const commit = name && findCommit(name);
  return commit ? { ...changeset, commit } : changeset;
}

export default {
  getReleaseLine: (changeset, ...rest) =>
    defaultChangelog.getReleaseLine(withOriginalCommit(changeset), ...rest),
  getDependencyReleaseLine: (changesets, ...rest) =>
    defaultChangelog.getDependencyReleaseLine(
      changesets.map((changeset) => withOriginalCommit(changeset)),
      ...rest,
    ),
};
