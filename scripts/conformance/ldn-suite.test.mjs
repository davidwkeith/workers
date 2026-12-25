import { test } from "node:test";
import assert from "node:assert/strict";

import { failures, readResults } from "./ldn-suite.mjs";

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
const passed = { outcome: "passed", info: "" };
const accepted = Object.fromEntries(REQUIRED.map((id) => [id, passed]));
const rejected = { testReceiverPostResponseConstraintsUnmet: passed };

test("readResults reads the report in the page", () => {
  const report = Buffer.from(
    JSON.stringify({
      results: {
        testReceiverGetResponse: {
          "earl:outcome": "earl:failed",
          "earl:info": "<code>HTTP 500</code>",
        },
        "test-receiver-report-html": "<tr></tr>",
      },
    }),
  ).toString("base64");
  assert.deepEqual(
    readResults(`<input name="test-report-value" value="${report}" />`),
    { testReceiverGetResponse: { outcome: "failed", info: "HTTP 500" } },
  );
});

test("readResults refuses a page with no report", () => {
  assert.throws(() => readResults("<p>Hello</p>"), /no test report/);
});

test("failures is empty when all required tests passed", () => {
  const optional = {
    testReceiverGetLDPConstrainedBy: { outcome: "inapplicable", info: "" },
  };
  assert.deepEqual(failures({ ...accepted, ...optional }, rejected), []);
});

test("a required test that did not run is a failure", () => {
  const result = { ...accepted };
  delete result.testReceiverPostLocation;
  result.testReceiverGetLDPContains = { outcome: "inapplicable", info: "" };
  assert.deepEqual(failures(result, rejected), [
    "testReceiverPostLocation",
    "testReceiverGetLDPContains",
  ]);
});

test("an optional test that failed is a failure", () => {
  const result = {
    ...accepted,
    testReceiverOptionsAcceptPost: { outcome: "failed", info: "" },
  };
  assert.deepEqual(failures(result, rejected), [
    "testReceiverOptionsAcceptPost",
  ]);
});

test("a bad notification that the inbox took is a failure", () => {
  assert.deepEqual(failures(accepted, {}), [
    "testReceiverPostResponseConstraintsUnmet",
  ]);
});
