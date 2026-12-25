import { mock, test } from "node:test";
import assert from "node:assert/strict";

import {
  checkBodies,
  emptyFolder,
  readFailures,
} from "./remotestorage-suite.mjs";

const EMPTY = "GET directory listing without a token";
const headers = (ray, type = "text/plain") =>
  `{:date=>"Fri, 25 Dec 2026 05:11:32 GMT", :content_type=>"${type}", :report_to=>"{\\"url\\":\\"${ray}\\"}", :cf_ray=>"${ray}", :connection=>"keep-alive"}`;
const jsonObject = (actual) => `Requests::GET a JSON object
  test_0001_works                                                 FAIL (0.15s)
Minitest::Assertion:         Expected: "no-cache"
          Actual: "${actual}"
        (eval):8:in \`must_equal'
`;
const folderDifference = (
  first,
  second,
) => `Requests::in a public folder::${EMPTY}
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
    folderDifference(headers("a-PDX"), headers("b-PDX")) +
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
      folderDifference(headers("a"), headers("b", "text/html")) + summary(1),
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

const BASE = "https://storage.example/a";

/** A small remoteStorage server in place of `fetch`. */
function serve(documents, answer = {}) {
  mock.method(globalThis, "fetch", async (url, init = {}) => {
    const { method = "GET", headers = {}, body } = init;
    const path = new URL(url).pathname.slice("/a".length);
    const override = answer[`${method} ${path}`];
    if (override) return override();
    if (!headers.authorization) return new Response("No", { status: 401 });
    if (method === "PUT") {
      documents.set(path, body);
      return new Response(null, { status: 201 });
    }
    if (path.endsWith("/")) {
      const names = [...documents.keys()]
        .filter((key) => key.startsWith(path))
        .map((key) => /^[^/]*\/?/.exec(key.slice(path.length))[0])
        .map(decodeURIComponent);
      return Response.json({
        items: Object.fromEntries(names.map((name) => [name, {}])),
      });
    }
    if (!documents.has(path)) return new Response(null, { status: 404 });
    const text = documents.get(path);
    if (method === "DELETE") documents.delete(path);
    return new Response(text);
  });
}

test("emptyFolder deletes documents in subfolders, whatever their names", async (t) => {
  t.after(() => mock.restoreAll());
  const documents = new Map([
    ["/x.json", ""],
    ["/my%20folder/Capture%20d'%C3%A9cran.jpg", ""],
    ["/my%20folder/deep/y", ""],
  ]);
  serve(documents);
  assert.equal(await emptyFolder(`${BASE}/`, "token"), 3);
  assert.equal(documents.size, 0);
});

test("emptyFolder fails when a listed document is not there", async (t) => {
  t.after(() => mock.restoreAll());
  serve(new Map(), {
    "GET /": () => Response.json({ items: { gone: {} } }),
  });
  await assert.rejects(emptyFolder(`${BASE}/`, "token"), /gave 404/);
});

const config = { storage_base_url: BASE, category: "api-test", token: "t" };

test("checkBodies accepts a correct server and leaves nothing there", async (t) => {
  t.after(() => mock.restoreAll());
  const documents = new Map();
  serve(documents);
  assert.deepEqual(await checkBodies(config), []);
  assert.equal(documents.size, 0);
});

test("checkBodies finds a wrong body", async (t) => {
  t.after(() => mock.restoreAll());
  serve(new Map(), {
    "GET /api-test/body-check.json": () => new Response("other"),
    "GET /public/api-test/none/": () => new Response("Empty", { status: 401 }),
  });
  assert.equal((await checkBodies(config)).length, 3);
});
