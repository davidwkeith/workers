/**
 * The rules of the Mastodon schema check, as functions over plain data. The CLI
 * is check.mjs, the requests are in samples.mjs, and the unit tests are in
 * lib.test.mjs. See conformance/mastodon-client-api/README.md.
 */

import { Validator } from "@cfworker/json-schema";

/** Compare two `X.Y.Z` versions; negative when `a` is the older one. */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * @typedef {object} Call
 * @property {string} call `METHOD /path/{parameter}`
 * @property {string} section Page of the Mastodon API documentation.
 * @property {string} docs
 * @property {string | null} since Mastodon version that added the call.
 * @property {boolean} deprecated
 * @property {Record<string, any>} responses
 */

/**
 * Every call in the schema document, in its order.
 *
 * @returns {Map<string, Call>}
 */
export function schemaCalls(document) {
  const calls = new Map();
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const docs = operation.externalDocs?.url ?? "";
      const call = `${method.toUpperCase()} ${path}`;
      calls.set(call, {
        call,
        docs,
        section: /\/methods\/([^/#]+)/.exec(docs)?.[1] ?? "other",
        since:
          /^(\d+\.\d+\.\d+)\b.* - added/m.exec(operation.description)?.[1] ??
          null,
        deprecated: operation.deprecated === true,
        responses: operation.responses,
      });
    }
  }
  return calls;
}

const NOT_VALIDATION = new Set(["example", "externalDocs", "description"]);

/**
 * The entity schemas, made ready for the validator: examples go (the validator
 * reads an `id` in them as a schema id), and "X or null" becomes an if/else, so
 * that an error in X is reported as that error and not as "no match". A
 * `ShallowQuote` beside a `Quote` goes too: it asks for one field that both have,
 * so each quote fits it, also a wrong one.
 */
export function prepareSchema(node, isPropertyMap = false) {
  if (Array.isArray(node)) return node.map((item) => prepareSchema(item));
  if (node === null || typeof node !== "object") return node;
  const branches = isPropertyMap
    ? undefined
    : node.oneOf?.filter(({ $ref }) => !$ref?.endsWith("/ShallowQuote"));
  if (branches?.length === 2) {
    const [value, nothing] = branches;
    if (nothing.type === "null") {
      return { if: { type: "null" }, else: prepareSchema(value) };
    }
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => isPropertyMap || !NOT_VALIDATION.has(key))
      .map(([key, value]) => [
        key,
        prepareSchema(value, !isPropertyMap && key === "properties"),
      ]),
  );
}

/** Keywords that only repeat an error that a nested keyword already gives. */
const CONTAINERS = new Set([
  "$ref",
  "if",
  "items",
  "properties",
  "additionalProperties",
]);

/** `Entity.field` of the schema node at a keyword location. */
function locate(schema, components, pointer) {
  const segments = pointer
    .split("/")
    .slice(1, -1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  let node = schema;
  let path = ["answer"];
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === "$ref") {
      const name = node.$ref.split("/").pop();
      node = components[name];
      // An enum has a name too, but the field that uses it says more.
      if (node.properties) path = [name];
    } else if (segments[i] === "properties") {
      i += 1;
      path.push(segments[i]);
      node = node.properties[segments[i]];
    } else {
      node = node[segments[i]];
    }
  }
  return path;
}

/**
 * Validate one answer. Each problem is `Entity.field (keyword)`, for example
 * `Account.uri (required)`, so one fault has one name wherever it shows.
 *
 * @returns {Map<string, string>} problem → the validator's words
 */
export function findProblems(body, schema, components) {
  const { errors } = new Validator(
    { ...schema, components: { schemas: components } },
    "2020-12",
    false,
  ).validate(body);
  // Below a oneOf with no match, the errors of each branch are only noise.
  const unions = errors
    .filter((error) => error.keyword === "oneOf")
    .map((error) => `${error.keywordLocation}/`);
  const problems = new Map();
  for (const { keyword, keywordLocation, instanceLocation, error } of errors) {
    if (CONTAINERS.has(keyword)) continue;
    if (unions.some((union) => keywordLocation.startsWith(union))) continue;
    const path = locate(schema, components, keywordLocation);
    if (keyword === "required") {
      path.push(/required property "(.*)"/.exec(error)?.[1] ?? "?");
    }
    const name = `${path.join(".")} (${keyword})`;
    if (!problems.has(name)) {
      problems.set(name, `${error} (at ${instanceLocation})`);
    }
  }
  return problems;
}

/** The text in calls.json for a call that is not (fully) supported. */
export function plannedState({ since }, reportedVersion) {
  return since && compareVersions(since, reportedVersion) > 0
    ? `planned (new in ${since})`
    : "planned";
}

const LEFT_OUT = /^left out: \S/;

/**
 * Compare calls.json with what the package does.
 *
 * @param {object} input
 * @param {Map<string, Call>} input.calls
 * @param {Record<string, Record<string, string>>} input.list calls.json `calls`
 * @param {Map<string, { stub: boolean }>} input.supported Calls with a sample.
 * @param {ReadonlySet<string>} input.routed Calls with no sample that a route
 *   answers.
 * @param {string} input.reportedVersion
 * @returns {string[]} violations
 */
export function checkList({ calls, list, supported, routed, reportedVersion }) {
  const violations = [];
  const listed = new Map();
  for (const [section, entries] of Object.entries(list)) {
    for (const [call, state] of Object.entries(entries)) {
      if (listed.has(call)) {
        violations.push(`${call}: is in calls.json two times.`);
      }
      listed.set(call, state);
      const known = calls.get(call);
      if (!known) {
        violations.push(`${call}: is in calls.json, but not in the schema.`);
      } else if (known.section !== section) {
        violations.push(
          `${call}: is under "${section}" in calls.json; put it under "${known.section}".`,
        );
      }
    }
  }
  for (const call of supported.keys()) {
    if (!calls.has(call)) {
      violations.push(`${call}: has a sample, but is not in the schema.`);
    }
  }
  for (const known of calls.values()) {
    const { call } = known;
    const state = listed.get(call);
    const answer = supported.get(call);
    if (answer) {
      if (answer.stub && state !== "stub") {
        violations.push(
          `${call}: the sample gets an empty answer. Give the sample data, or list the call as "stub" in calls.json.`,
        );
      } else if (!answer.stub && state !== undefined) {
        violations.push(
          `${call}: is supported now. Remove its line from calls.json.`,
        );
      }
      continue;
    }
    if (routed.has(call)) {
      violations.push(
        `${call}: a route answers it now. Remove its line from calls.json and add a sample to scripts/mastodon-schema/samples.mjs.`,
      );
      continue;
    }
    const planned = plannedState(known, reportedVersion);
    if (state === undefined) {
      violations.push(
        `${call}: is not supported and not in calls.json. Add it under "${known.section}" as "${planned}".`,
      );
    } else if (state !== planned && !LEFT_OUT.test(state)) {
      violations.push(
        `${call}: has the state "${state}" in calls.json. Use "${planned}" or "left out: <reason>".`,
      );
    }
  }
  return violations;
}

/**
 * Compare the problems in the answers with differences.json.
 *
 * @param {object} input
 * @param {Map<string, { call: string, error: string }>} input.problems
 * @param {{ newer: Record<string, string>, faults: Record<string, string>, accepted: Record<string, string> }} input.differences
 * @param {string} input.reportedVersion
 * @returns {string[]} violations
 */
export function checkDifferences({ problems, differences, reportedVersion }) {
  const violations = [];
  const known = new Set();
  for (const group of ["newer", "faults", "accepted"]) {
    for (const [name, value] of Object.entries(differences[group])) {
      if (known.has(name)) {
        violations.push(`${name}: is in differences.json two times.`);
      }
      known.add(name);
      if (!problems.has(name)) {
        violations.push(
          `${name}: does not occur any more. Remove its line from differences.json.`,
        );
      } else if (
        group === "newer" &&
        compareVersions(value, reportedVersion) <= 0
      ) {
        violations.push(
          `${name}: Mastodon ${value} has this field, and the package reports ${reportedVersion}. Send the field.`,
        );
      }
    }
  }
  for (const [name, { call, error }] of problems) {
    if (!known.has(name)) {
      violations.push(`${name}: wrong shape in ${call}. ${error}`);
    }
  }
  return violations;
}

/** calls.json `calls`, brought up to date. A "left out" reason stays. */
export function updateList({ calls, list, supported, reportedVersion }) {
  const old = Object.assign({}, ...Object.values(list));
  const updated = {};
  for (const known of calls.values()) {
    const answer = supported.get(known.call);
    if (answer && !answer.stub) continue;
    (updated[known.section] ??= {})[known.call] = answer
      ? "stub"
      : LEFT_OUT.test(old[known.call] ?? "")
        ? old[known.call]
        : plannedState(known, reportedVersion);
  }
  return Object.fromEntries(
    Object.entries(updated).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** A Markdown page: the totals, then each section with all of its calls. */
export function report({ calls, list, differences, reportedVersion }) {
  const states = Object.assign({}, ...Object.values(list));
  const count = (test) =>
    [...calls.keys()].filter((call) => test(states[call])).length;
  const lines = [
    "# Mastodon client API",
    "",
    `The schema has ${calls.size} calls. The package reports version ${reportedVersion}.`,
    "",
    `- Supported: ${count((state) => state === undefined)}`,
    `- Stub (the answer has the correct shape, but it is always empty or fixed): ${count((state) => state === "stub")}`,
    `- Planned: ${count((state) => state?.startsWith("planned"))}, of which ${count((state) => state?.startsWith("planned ("))} are newer than ${reportedVersion}`,
    `- Left out on purpose: ${count((state) => LEFT_OUT.test(state ?? ""))}`,
  ];
  const sections = new Map();
  for (const known of calls.values()) {
    sections.set(known.section, [
      ...(sections.get(known.section) ?? []),
      known,
    ]);
  }
  for (const [section, entries] of [...sections].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push("", `## ${section}`, "", "| Call | State |", "| --- | --- |");
    for (const { call, docs, deprecated } of entries) {
      const state = states[call] ?? "supported";
      lines.push(
        `| [\`${call}\`](${docs}) | ${state}${deprecated ? ", deprecated in Mastodon" : ""} |`,
      );
    }
  }
  const groups = {
    faults: "Known faults in the answers",
    newer: `Fields that are newer than ${reportedVersion}`,
    accepted: "Accepted differences",
  };
  for (const [group, title] of Object.entries(groups)) {
    lines.push("", `## ${title}`, "");
    for (const [name, value] of Object.entries(differences[group])) {
      lines.push(`- \`${name}\`: ${value}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
