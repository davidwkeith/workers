import { describe, expect, it } from "vitest";

import { canonicalPath, decodeName } from "./encoding.js";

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
  });

  it("never makes a separator of an encoded slash", () => {
    expect(canonicalPath("/public%2Fnotes/x")).toBe("/public%2Fnotes/x");
  });

  it("leaves a malformed segment as it is", () => {
    expect(canonicalPath("/%E0%A4%A/x")).toBe("/%E0%A4%A/x");
  });
});

describe("decodeName", () => {
  it("decodes a name, but not an encoded slash or a malformed one", () => {
    expect(decodeName("Capture%20d%27%C3%A9cran.jpg")).toBe(
      "Capture d'écran.jpg",
    );
    expect(decodeName("a%2Fb")).toBe("a%2Fb");
    expect(decodeName("%zz")).toBe("%zz");
  });
});
