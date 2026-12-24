/**
 * Runs the W3C RDF 1.1 syntax tests (https://github.com/w3c/rdf-tests) against
 * `@dwk/rdf`: Turtle, TriG, N-Triples and N-Quads. The JSON-LD code path is a
 * documented subset with its own unit tests, so it is not part of this suite.
 *
 * Usage (after `pnpm build`), with a checkout of w3c/rdf-tests:
 *   node scripts/conformance/rdf-suite.mjs <checkout>
 *
 * Exits 1 when a test fails, or when a manifest has fewer tests than expected
 * (so an empty or moved checkout cannot pass).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MF = "http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFT = "http://www.w3.org/ns/rdftest#";
const BASE = "https://w3c.github.io/rdf-tests/rdf/rdf11/";

/** Directory, media type, and the smallest number of tests that counts as a run. */
export const SUITES = [
  { dir: "rdf-turtle", mediaType: "text/turtle", atLeast: 300 },
  { dir: "rdf-trig", mediaType: "application/trig", atLeast: 350 },
  { dir: "rdf-n-triples", mediaType: "application/n-triples", atLeast: 70 },
  { dir: "rdf-n-quads", mediaType: "application/n-quads", atLeast: 87 },
];

/** The tests in a manifest: name, kind, and the file names of input and result. */
export function readManifest(quads, base) {
  const tests = new Map();
  for (const { subject, predicate, object } of quads) {
    const test = tests.get(subject.value) ?? { name: subject.value };
    if (predicate.value === RDF_TYPE && object.value.startsWith(RDFT)) {
      test.kind = object.value.slice(RDFT.length);
    } else if (predicate.value === `${MF}action`) {
      test.action = object.value.slice(base.length);
    } else if (predicate.value === `${MF}result`) {
      test.result = object.value.slice(base.length);
    }
    tests.set(subject.value, test);
  }
  return [...tests.values()]
    .filter((test) => test.kind)
    .map((test) => ({ ...test, name: test.name.split("#").at(-1) }));
}

function termKey(term, blanks) {
  switch (term.termType) {
    case "BlankNode":
      return `_:${blanks?.get(term.value) ?? ""}`;
    case "Literal":
      return JSON.stringify([term.value, term.language, term.datatype.value]);
    default:
      return `${term.termType} ${term.value}`;
  }
}

const quadKey = (quad, blanks) =>
  ["subject", "predicate", "object", "graph"]
    .map((position) => termKey(quad[position], blanks))
    .join(" ");

const blankLabels = (quads) => [
  ...new Set(
    quads.flatMap((quad) =>
      [quad.subject, quad.object, quad.graph]
        .filter((term) => term.termType === "BlankNode")
        .map((term) => term.value),
    ),
  ),
];

/** What each blank node looks like when every other blank node is anonymous. */
function signatures(quads) {
  return new Map(
    blankLabels(quads).map((label) => [
      label,
      quads
        .map((quad) => quadKey(quad, new Map([[label, "self"]])))
        .filter((key) => key.includes("_:self"))
        .sort()
        .join("\n"),
    ]),
  );
}

const distinct = (quads) => [
  ...new Map(
    quads.map((quad) => [
      quadKey(quad, { get: (label) => `label:${label}` }),
      quad,
    ]),
  ).values(),
];

/** Whether two datasets are the same apart from the names of their blank nodes. */
export function isomorphic(left, right) {
  const a = distinct(left);
  const b = distinct(right);
  if (a.length !== b.length) return false;
  const signaturesA = signatures(a);
  const signaturesB = signatures(b);
  if (signaturesA.size !== signaturesB.size) return false;
  const labels = [...signaturesA.keys()];
  const identity = new Map([...signaturesB.keys()].map((l) => [l, l]));
  const target = new Set(b.map((quad) => quadKey(quad, identity)));
  const mapping = new Map();
  const used = new Set();

  const search = (index) => {
    if (index === labels.length) {
      return a.every((quad) => target.has(quadKey(quad, mapping)));
    }
    const label = labels[index];
    for (const [candidate, signature] of signaturesB) {
      if (used.has(candidate) || signature !== signaturesA.get(label)) continue;
      mapping.set(label, candidate);
      used.add(candidate);
      if (search(index + 1)) return true;
      mapping.delete(label);
      used.delete(candidate);
    }
    return false;
  };
  return search(0);
}

/** Run one test. Returns null when it passes, or the reason it fails. */
export async function runTest(test, { parse, read, mediaType, baseIRI }) {
  let quads;
  try {
    quads = await parse(read(test.action), mediaType, { baseIRI });
  } catch (error) {
    return test.kind.includes("Negative") ? null : `refused: ${error.message}`;
  }
  if (test.kind.includes("Negative")) return "accepted, but it is not valid";
  if (!test.kind.endsWith("Eval")) return null;
  const expected = await parse(read(test.result), "application/n-quads");
  return isomorphic(quads, expected) ? null : "a different graph";
}

async function main(checkout) {
  const { parse } = await import("../../packages/rdf/dist/index.js");
  let failed = false;
  for (const { dir, mediaType, atLeast } of SUITES) {
    const base = `${BASE}${dir}/`;
    const read = (file) =>
      readFileSync(join(checkout, "rdf", "rdf11", dir, file), "utf8");
    const manifest = await parse(read("manifest.ttl"), "text/turtle", {
      baseIRI: `${base}manifest.ttl`,
    });
    const tests = readManifest(manifest, base);
    const problems = [];
    for (const test of tests) {
      const problem = await runTest(test, {
        parse,
        read,
        mediaType,
        baseIRI: `${base}${test.action}`,
      });
      if (problem) problems.push(`${test.name} (${test.kind}): ${problem}`);
    }
    console.log(`${dir}: ${tests.length - problems.length}/${tests.length}`);
    for (const problem of problems) console.log(`  ✗ ${problem}`);
    if (tests.length < atLeast) {
      console.log(`  ✗ expected at least ${atLeast} tests`);
    }
    if (problems.length > 0 || tests.length < atLeast) failed = true;
  }
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [checkout] = process.argv.slice(2);
  if (!checkout) {
    console.error("Usage: rdf-suite.mjs <checkout of w3c/rdf-tests>");
    process.exitCode = 2;
  } else {
    await main(checkout);
  }
}
