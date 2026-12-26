import { describe, expect, it } from "vitest";

import {
  checkPublication,
  documentRecord,
  documentRkey,
  documentUri,
  publicationRecord,
  publicationUri,
  stableRkey,
  standardSiteLinks,
  verificationPath,
  type Publication,
  type StandardDocument,
} from "./records.js";

const publication: Publication = {
  did: "did:plc:owneraaaaaaaaaaaaaaaaaaa",
  rkey: "3lwafzkjqm25s",
  url: "https://site.example",
  name: "A site",
};
const document: StandardDocument = {
  path: "/posts/hello",
  title: "Hello",
  publishedAt: "2026-12-26T10:00:00Z",
};
const graphemes = (value: unknown): number =>
  [...new Intl.Segmenter().segment(value as string)].length;

describe("stableRkey", () => {
  it("is a TID that carries the date", () => {
    const key = stableRkey("2026-12-26T10:00:00.123Z", "/posts/hello");
    expect(key).toMatch(/^[234567a-j][234567a-z]{12}$/);
    let value = 0n;
    for (const c of key) {
      value =
        value * 32n + BigInt("234567abcdefghijklmnopqrstuvwxyz".indexOf(c));
    }
    expect(Number(value / 1024n / 1000n)).toBe(
      Date.UTC(2026, 11, 26, 10, 0, 0, 123),
    );
  });

  // A changed algorithm would give every published article a second record.
  it("never changes", () => {
    expect(stableRkey("2026-12-26T10:00:00.000Z", "/posts/hello")).toBe(
      "3n5ku2ismwgze",
    );
  });

  it("sorts by date, and differs for articles of the same moment", () => {
    const at = "2026-12-26T00:00:00Z";
    const keys = Array.from({ length: 200 }, (_, i) =>
      stableRkey(at, `/posts/${i}`),
    );
    expect(new Set(keys).size).toBe(200);
    const next = stableRkey("2026-12-26T00:00:00.001Z", "/");
    expect(keys.every((key) => key < next)).toBe(true);
  });

  it("accepts a date before 1970 and refuses one that is none", () => {
    expect(stableRkey("1969-01-01", "/a")).toMatch(/^2222/);
    expect(() => stableRkey("yesterday", "/a")).toThrow("not a valid date");
  });
});

describe("documentRkey", () => {
  // The same values are in spec/packages/standard-site.md, for other writers.
  it.each([
    [
      "2026-12-26T10:00:00.000Z",
      "3lwafzkjqm25s",
      "/posts/hello",
      "3n5ku2ismhbom",
    ],
    [
      "2026-12-26T10:00:00.000Z",
      "2xewzdeb5bjyt",
      "/posts/hello",
      "3n5ku2isma6c3",
    ],
    [
      "2026-12-26T10:00:00.000Z",
      "3lwafzkjqm25s",
      "/posts/hello/",
      "3n5ku2isme2wb",
    ],
    [
      "2022-07-08T10:00:00.250Z",
      "3lwafzkjqm25s",
      "/blog/caf%C3%A9/",
      "3j5d33ysb2ysi",
    ],
    ["1969-07-20T20:17:40.000Z", "3lwafzkjqm25s", "/", "222222222rewq"],
    ["2026-01-01T00:00:00Z", "3lwafzkjqm25s", "/notes/hello/", "3mbd3542knjsl"],
  ])("gives %s, %s and %s the key %s", (publishedAt, rkey, path, key) => {
    expect(documentRkey({ rkey }, { path, publishedAt })).toBe(key);
  });
});

describe("a publication", () => {
  it.each<[string, Partial<Publication>]>([
    ["a trailing slash", { url: "https://site.example/" }],
    ["http", { url: "http://site.example" }],
    ["a query", { url: "https://site.example?x" }],
    ["no URL", { url: "site.example" }],
    ["no DID", { did: "site.example" }],
    ["a key that is no TID", { rkey: "self" }],
    ["an empty name", { name: " " }],
  ])("with %s is refused", (_name, change) => {
    expect(() => checkPublication({ ...publication, ...change })).toThrow(
      "@dwk/standard-site",
    );
  });

  it("is verified at the path that the documentation gives", () => {
    expect(verificationPath(publication)).toBe(
      "/.well-known/site.standard.publication",
    );
    const blog = { ...publication, url: "https://site.example/my/blog" };
    expect(() => checkPublication(blog)).not.toThrow();
    expect(verificationPath(blog)).toBe(
      "/.well-known/site.standard.publication/my/blog",
    );
  });

  it("becomes a record with only the fields that it has", () => {
    expect(publicationRecord(publication)).toEqual({
      $type: "site.standard.publication",
      url: "https://site.example",
      name: "A site",
    });
    expect(
      publicationRecord({
        ...publication,
        description: "About",
        showInDiscover: false,
      }),
    ).toMatchObject({
      description: "About",
      preferences: { showInDiscover: false },
    });
  });
});

describe("a document", () => {
  it("becomes a record that belongs to the publication", () => {
    expect(
      documentRecord(publication, {
        ...document,
        updatedAt: new Date("2026-12-27T10:00:00Z"),
        description: " Short ",
        tags: ["#web", "web", " open ", ""],
        textContent: "The text.",
      }),
    ).toEqual({
      $type: "site.standard.document",
      site: `at://${publication.did}/site.standard.publication/${publication.rkey}`,
      path: "/posts/hello",
      title: "Hello",
      publishedAt: "2026-12-26T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
      description: "Short",
      tags: ["web", "open"],
      textContent: "The text.",
    });
  });

  it("has no update date when it was not updated", () => {
    const record = documentRecord(publication, {
      ...document,
      updatedAt: document.publishedAt,
    });
    expect(record).not.toHaveProperty("updatedAt");
  });

  it("stays within the limits of the lexicon", () => {
    const family = "👨‍👩‍👧‍👦";
    const record = documentRecord(publication, {
      ...document,
      title: "é".repeat(501),
      description: family.repeat(3000),
      tags: ["x".repeat(200)],
    });
    expect(graphemes(record.title)).toBe(500);
    expect((record.title as string).endsWith("é…")).toBe(true);
    const { description } = record as unknown as { description: string };
    expect(new TextEncoder().encode(description).length).toBeLessThanOrEqual(
      30_000,
    );
    // Never half of a character.
    expect(description.replaceAll(family, "")).toBe("…");
    expect((record.tags as string[])[0]).toHaveLength(128);
    expect(
      documentRecord(publication, { ...document, title: "é".repeat(500) })
        .title,
    ).toBe("é".repeat(500));
  });

  it("leaves out a text that is too long, and does not cut it", () => {
    const record = (length: number): object =>
      documentRecord(publication, {
        ...document,
        textContent: "x".repeat(length),
      });
    expect(record(100_000)).toHaveProperty("textContent");
    expect(record(100_001)).not.toHaveProperty("textContent");
  });

  it("is refused without a title or with a relative path", () => {
    expect(() =>
      documentRecord(publication, { ...document, title: " " }),
    ).toThrow("title");
    expect(() =>
      documentRecord(publication, { ...document, path: "posts/hello" }),
    ).toThrow("path");
  });
});

describe("standardSiteLinks", () => {
  it("names the publication, and the article on its page", () => {
    const site = {
      rel: "site.standard.publication",
      href: publicationUri(publication),
    };
    expect(standardSiteLinks(publication)).toEqual([site]);
    expect(standardSiteLinks(publication, document)).toEqual([
      {
        rel: "site.standard.document",
        href: `at://${publication.did}/site.standard.document/${documentRkey(publication, document)}`,
      },
      site,
    ]);
    expect(documentUri(publication, document)).toContain(
      documentRkey(publication, {
        path: document.path,
        publishedAt: new Date(document.publishedAt),
      }),
    );
  });
});
