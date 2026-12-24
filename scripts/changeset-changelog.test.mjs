import assert from "node:assert/strict";
import { test } from "node:test";

import { originalName, withOriginalCommit } from "./changeset-changelog.mjs";

test("originalName finds the changeset that a part came from", () => {
  assert.equal(originalName("webdav-copy-move-group-1"), "webdav-copy-move");
  assert.equal(originalName("pre/webdav-copy-group-2"), "webdav-copy");
  assert.equal(originalName("webdav-copy-move"), null);
  assert.equal(originalName("release-group-script"), "release");
});

test("withOriginalCommit cites the original, and keeps what it cannot find", () => {
  const find = (name) => (name === "copy" ? "1111111" : undefined);
  const part = { id: "copy-group-1", commit: "2222222", summary: "Copy" };
  assert.deepEqual(withOriginalCommit(part, find), {
    ...part,
    commit: "1111111",
  });
  for (const id of ["copy", "release-group-script"]) {
    const other = { id, commit: "2222222", summary: "Other" };
    assert.equal(withOriginalCommit(other, find), other);
  }
});
