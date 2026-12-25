/**
 * Unit tests for the Mastodon schema check (scripts/mastodon-schema/lib.mjs).
 * They use a small schema, so they need no build and no network. The check of
 * the real package runs in CI as `mastodon-schema:check`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkDifferences,
  checkList,
  compareVersions,
  findProblems,
  prepareSchema,
  report,
  schemaCalls,
  updateList,
} from "./lib.mjs";

const REPORTED = "4.2.0";

const operation = (page, since, more = {}) => ({
  description: `Words.\n\nVersion history:\n\n${since} - added\\\n9.9.9 - changed`,
  externalDocs: { url: `https://docs.joinmastodon.org/methods/${page}/#x` },
  responses: {},
  ...more,
});

const calls = schemaCalls({
  paths: {
    "/api/v1/lists": {
      get: operation("lists", "2.1.0"),
      post: operation("lists", "2.1.0"),
    },
    "/api/v2/notifications": { get: operation("notifications", "4.3.0") },
    "/api/v1/instance": {
      get: operation("instance", "1.1.0", { deprecated: true }),
    },
  },
});

/** A correct list, with one call that is supported and one stub. */
const fixture = () => ({
  calls,
  list: {
    lists: { "GET /api/v1/lists": "stub", "POST /api/v1/lists": "planned" },
    notifications: { "GET /api/v2/notifications": "planned (new in 4.3.0)" },
  },
  supported: new Map([
    ["GET /api/v1/instance", { stub: false }],
    ["GET /api/v1/lists", { stub: true }],
  ]),
  routed: new Set(),
  reportedVersion: REPORTED,
});

const components = prepareSchema(
  {
    Account: {
      type: "object",
      // An example with an `id` must not confuse the validator.
      example: { id: "https://example.com/1" },
      properties: {
        id: { type: "string" },
        description: { type: "string" },
        url: { type: ["string", "null"], format: "uri" },
        moved: {
          oneOf: [{ $ref: "#/components/schemas/Account" }, { type: "null" }],
        },
        kind: { $ref: "#/components/schemas/KindEnum" },
        quote: {
          oneOf: [
            { $ref: "#/components/schemas/Quote" },
            { $ref: "#/components/schemas/ShallowQuote" },
            { type: "null" },
          ],
        },
      },
      required: ["id"],
    },
    Quote: {
      type: "object",
      properties: { of: { $ref: "#/components/schemas/Account" } },
    },
    ShallowQuote: {
      type: "object",
      properties: { of_id: { type: "string" } },
    },
    KindEnum: { type: "string", enum: ["person", "group"] },
  },
  true,
);

const problems = (body) => [
  ...findProblems(
    body,
    { type: "array", items: { $ref: "#/components/schemas/Account" } },
    components,
  ).keys(),
];

test("reports a fault in a quote", () => {
  assert.deepEqual(problems([{ id: "1", quote: null }]), []);
  assert.deepEqual(problems([{ id: "1", quote: { of: { id: "2" } } }]), []);
  assert.deepEqual(problems([{ id: "1", quote: { of: {} } }]), [
    "Account.id (required)",
  ]);
});

test("compares versions as numbers", () => {
  assert.ok(compareVersions("4.10.0", "4.9.1") > 0);
  assert.equal(compareVersions("4.2.0", "4.2.0"), 0);
});

test("reads the section, the version and the deprecation of a call", () => {
  const call = calls.get("GET /api/v1/instance");
  assert.equal(call.section, "instance");
  assert.equal(call.since, "1.1.0");
  assert.equal(call.deprecated, true);
});

test("accepts a correct answer, also with null and unknown fields", () => {
  assert.deepEqual(
    problems([{ id: "1", url: null, moved: null, kind: "group", other: 1 }]),
    [],
  );
});

test("names a problem by its entity and field, at each depth", () => {
  assert.deepEqual(problems([{ moved: { url: "104", id: "2" } }]).sort(), [
    "Account.id (required)",
    "Account.url (format)",
  ]);
  assert.deepEqual(problems([{ id: 1, description: 2, kind: "bot" }]).sort(), [
    "Account.description (type)",
    "Account.id (type)",
    "Account.kind (enum)",
  ]);
  assert.deepEqual(problems({}), ["answer (type)"]);
});

test("passes when the list agrees with the package", () => {
  assert.deepEqual(checkList(fixture()), []);
});

test("fails for an unsupported call that is not on the list", () => {
  const input = fixture();
  delete input.list.lists["POST /api/v1/lists"];
  const [violation, ...rest] = checkList(input);
  assert.match(violation, /POST \/api\/v1\/lists: .*not in calls\.json/);
  assert.deepEqual(rest, []);
});

test("fails for a listed call that the package supports", () => {
  const withSample = fixture();
  withSample.supported.set("POST /api/v1/lists", { stub: false });
  assert.match(checkList(withSample).join(), /Remove its line/);

  const withRoute = fixture();
  withRoute.routed.add("POST /api/v1/lists");
  assert.match(checkList(withRoute).join(), /a route answers it now/);
});

test("fails when a stub gets data, or data becomes a stub", () => {
  const input = fixture();
  input.supported.set("GET /api/v1/lists", { stub: false });
  input.supported.set("GET /api/v1/instance", { stub: true });
  const violations = checkList(input);
  assert.equal(violations.length, 2);
  assert.match(violations.join(), /GET \/api\/v1\/lists: is supported now/);
  assert.match(violations.join(), /GET \/api\/v1\/instance: .*empty answer/);
});

test("permits a call that is left out only with a reason", () => {
  const input = fixture();
  input.list.lists["POST /api/v1/lists"] = "left out: one owner";
  assert.deepEqual(checkList(input), []);
  input.list.lists["POST /api/v1/lists"] = "left out: ";
  assert.equal(checkList(input).length, 1);
});

test("fails for an unknown call, a wrong section and a missing mark", () => {
  const input = fixture();
  input.list.lists["GET /api/v1/gone"] = "planned";
  delete input.list.notifications["GET /api/v2/notifications"];
  input.list.lists["GET /api/v2/notifications"] = "planned";
  const violations = checkList(input).join("\n");
  assert.match(violations, /gone: is in calls\.json, but not in the schema/);
  assert.match(violations, /put it under "notifications"/);
  assert.match(violations, /Use "planned \(new in 4\.3\.0\)"/);
});

test("compares the problems with the known differences", () => {
  const input = {
    problems: new Map([
      ["A.new (required)", { call: "GET /a", error: "no" }],
      ["A.fault (type)", { call: "GET /a", error: "no" }],
    ]),
    differences: {
      newer: { "A.new (required)": "4.3.0" },
      faults: { "A.fault (type)": "reason" },
      accepted: {},
    },
    reportedVersion: REPORTED,
  };
  assert.deepEqual(checkDifferences(input), []);

  // The package now reports the version that has the field.
  assert.match(
    checkDifferences({ ...input, reportedVersion: "4.3.0" }).join(),
    /Send the field/,
  );
  // A new problem, and one that is corrected.
  input.problems.delete("A.fault (type)");
  input.problems.set("B.id (required)", { call: "GET /b", error: "no" });
  const violations = checkDifferences(input);
  assert.equal(violations.length, 2);
  assert.match(violations.join(), /A\.fault .*does not occur any more/);
  assert.match(violations.join(), /B\.id .*wrong shape in GET \/b/);
});

test("writes a list that passes, and keeps the reasons", () => {
  const input = fixture();
  input.list = { old: { "POST /api/v1/lists": "left out: one owner" } };
  const list = updateList(input);
  assert.equal(list.lists["POST /api/v1/lists"], "left out: one owner");
  assert.deepEqual(checkList({ ...input, list }), []);
});

test("reports the totals", () => {
  const text = report({
    ...fixture(),
    differences: { newer: {}, faults: {}, accepted: {} },
  });
  assert.match(text, /- Supported: 1\n/);
  assert.match(text, /- Planned: 2, of which 1 are newer than 4\.2\.0/);
  assert.match(text, /\/api\/v1\/instance`\]\(.*\) \| supported, deprecated/);
});
