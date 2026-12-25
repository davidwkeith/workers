import { test } from "node:test";
import assert from "node:assert/strict";

import { readFailures } from "./remotestorage-suite.mjs";

const EMPTY = "GET directory listing without a token";
const headers = (ray, type = "text/plain") =>
  `{:date=>"Fri, 25 Dec 2026 05:11:32 GMT", :content_type=>"${type}", :report_to=>"{\\"url\\":\\"${ray}\\"}", :cf_ray=>"${ray}", :connection=>"keep-alive"}`;
const jsonObject = (actual) => `Requests::GET a JSON object
  test_0001_works                                                 FAIL (0.15s)
Minitest::Assertion:         Expected: "no-cache"
          Actual: "${actual}"
        (eval):8:in \`must_equal'
`;
const emptyFolder = (first, second) => `Requests::in a public folder::${EMPTY}
  test_0001_is not allowed                                        PASS (0.05s)
GET request failed with: 401 Unauthorized
  test_0002_doesn't expose if folder is empty                     FAIL (0.11s)
Minitest::Assertion:         --- expected
        +++ actual
        @@ -1 +1 @@
        -${first}
        +${second}
        (eval):8:in \`must_equal'
`;
const summary = (failures, tests = 53) =>
  `Finished in 9.58895s\n${tests} tests, 211 assertions, ${failures} failures, 0 errors, 0 skips\n`;

test("the known differences are not failures", () => {
  const output =
    jsonObject("no-cache, no-transform") +
    emptyFolder(headers("a-PDX"), headers("b-PDX")) +
    summary(2);
  assert.deepEqual(readFailures(output), {
    known: [
      "Requests::GET a JSON object works",
      `Requests::in a public folder::${EMPTY} doesn't expose if folder is empty`,
    ],
    failed: [],
  });
});

test("a known test that fails in another way is a failure", () => {
  assert.equal(
    readFailures(jsonObject("public") + summary(1)).failed.length,
    1,
  );
  assert.equal(
    readFailures(
      emptyFolder(headers("a"), headers("b", "text/html")) + summary(1),
    ).failed.length,
    1,
  );
});

test("every other failure is a failure", () => {
  const output = `Requests::PUT with Content-Range
  test_0001_returns a 400                                         FAIL (0.32s)
Minitest::Assertion:         Expected: 400
${summary(1)}`;
  assert.deepEqual(readFailures(output).failed, [
    "Requests::PUT with Content-Range returns a 400",
  ]);
});

test("a run that stopped early is a failure", () => {
  assert.equal(readFailures("").failed.length, 1);
  assert.equal(readFailures(summary(0, 0)).failed.length, 1);
  assert.equal(readFailures(summary(3)).failed.length, 1);
  assert.deepEqual(readFailures(summary(0)).failed, []);
});
