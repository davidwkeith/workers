import { describe, expect, it } from "vitest";

import { canonicalKey, canonicalPath, decodeName } from "./encoding.js";

describe("canonicalPath", () => {
  it.each([
    ["/documents/note.txt", "/documents/note.txt"],
    ["/a/", "/a/"],
    ["/", "/"],
    ["/d'eau", "/d%27eau"],
    ["/d%27eau", "/d%27eau"],
    ["/%c3%a9", "/%C3%A9"],
    ["/a+b", "/a%2Bb"],
    ["/%64ocuments/x", "/documents/x"],
  ])("gives %s as %s", (path, canonical) => {
    expect(canonicalPath(path)).toBe(canonical);
    expect(canonicalPath(canonical)).toBe(canonical);
    expect(canonicalKey(path)).toBe(canonical);
  });

  it.each(["/public%2Fnotes/x", "/a/b%2fc", "/%E0%A4%A/x", "/%zz"])(
    "refuses %s, which holds something that is not a name",
    (path) => {
      expect(canonicalPath(path)).toBeNull();
    },
  );
});

describe("canonicalKey", () => {
  it("takes the text of a segment that is not a name as its name", () => {
    expect(canonicalKey("/a%2Fb/%zz")).toBe("/a%252Fb/%25zz");
  });
});

describe("decodeName", () => {
  it("decodes a name, and gives null for an encoded slash or a malformed one", () => {
    expect(decodeName("Capture%20d%27%C3%A9cran.jpg")).toBe(
      "Capture d'écran.jpg",
    );
    expect(decodeName("a%2Fb")).toBeNull();
    expect(decodeName("%zz")).toBeNull();
  });
});
