import { test } from "node:test";
import assert from "node:assert/strict";

import { isomorphic, readManifest, runTest } from "./rdf-suite.mjs";

const iri = (value) => ({ termType: "NamedNode", value });
const blank = (value) => ({ termType: "BlankNode", value });
const graph = { termType: "DefaultGraph", value: "" };
const quad = (subject, object, predicate = iri("urn:p")) => ({
  subject,
  predicate,
  object,
  graph,
});

test("isomorphic ignores the names of blank nodes", () => {
  const ring = (x, y, z) => [
    quad(blank(x), blank(y)),
    quad(blank(y), blank(z)),
    quad(blank(z), blank(x)),
  ];
  assert.equal(isomorphic(ring("a", "b", "c"), ring("3", "1", "2")), true);
});

test("isomorphic finds a different shape, term or size", () => {
  const chain = [quad(blank("a"), blank("b")), quad(blank("b"), blank("a"))];
  const loops = [quad(blank("a"), blank("a")), quad(blank("b"), blank("b"))];
  assert.equal(isomorphic(chain, loops), false);
  assert.equal(
    isomorphic(
      [quad(iri("urn:a"), iri("urn:b"))],
      [quad(iri("urn:a"), blank("b"))],
    ),
    false,
  );
  assert.equal(isomorphic(chain, chain.slice(1)), false);
});

test("isomorphic counts a repeated quad once", () => {
  const one = quad(iri("urn:a"), blank("x"));
  assert.equal(isomorphic([one, one], [one]), true);
});

test("readManifest reads the kind and the files of each test", () => {
  const mf = "http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#";
  const base = "https://tests.example/";
  const subject = iri(`${base}manifest.ttl#t1`);
  assert.deepEqual(
    readManifest(
      [
        quad(
          subject,
          iri("http://www.w3.org/ns/rdftest#TestTurtleEval"),
          iri("http://www.w3.org/1999/02/22-rdf-syntax-ns#type"),
        ),
        quad(subject, iri(`${base}t1.ttl`), iri(`${mf}action`)),
        quad(subject, iri(`${base}t1.nt`), iri(`${mf}result`)),
        quad(iri(base), iri(`${mf}Manifest`), iri("urn:other")),
      ],
      base,
    ),
    [{ name: "t1", kind: "TestTurtleEval", action: "t1.ttl", result: "t1.nt" }],
  );
});

test("runTest: a negative test passes only when the parser refuses it", async () => {
  const context = { read: () => "", mediaType: "text/turtle", baseIRI: "" };
  const negative = { kind: "TestTurtleNegativeSyntax", action: "x" };
  const refuse = async () => {
    throw new Error("no");
  };
  const accept = async () => [];
  assert.equal(await runTest(negative, { ...context, parse: refuse }), null);
  assert.match(
    await runTest(negative, { ...context, parse: accept }),
    /not valid/,
  );
  const positive = { kind: "TestTurtlePositiveSyntax", action: "x" };
  assert.match(
    await runTest(positive, { ...context, parse: refuse }),
    /refused: no/,
  );
});
