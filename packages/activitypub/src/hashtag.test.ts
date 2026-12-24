import { describe, expect, it } from "vitest";

import { hashtagKey, postHashtags } from "./hashtag.js";

describe("hashtagKey", () => {
  it.each([
    ["#Web", "web"],
    [" WEB ", "web"],
    ["Café", "cafe"],
    ["Cafe\u0301", "cafe"],
    ["Malmø", "malmo"],
    ["ŁÓDŹ", "lodz"],
    ["Straße", "straße"],
    ["Huế", "huế"],
    ["ＷＥＢ", "web"],
    ["が", "が"],
    ["Йога", "йога"],
    ["हिन्दी", "हिन्दी"],
  ])("gives %s the key %s", (name, key) => {
    expect(hashtagKey(name)).toBe(key);
  });
});

describe("postHashtags", () => {
  it("gives each hashtag once, and nothing else", () => {
    expect(
      postHashtags({
        type: "Note",
        tag: [
          { type: "Hashtag", name: "#Web", href: "https://a.example/t/web" },
          { type: "Hashtag", name: "web" },
          { type: "Mention", name: "@bob@a.example" },
          { type: "Hashtag", name: "#Fig" },
        ],
      }),
    ).toEqual(["web", "fig"]);
  });

  it("reads one hashtag that is not in a list", () => {
    expect(postHashtags({ tag: { type: "Hashtag", name: "#x" } })).toEqual([
      "x",
    ]);
  });

  it("limits what a peer can put in the index", () => {
    const tag = Array.from({ length: 500 }, (_, n) => ({
      type: "Hashtag",
      name: `#t${n}`,
    }));
    expect(postHashtags({ tag })).toHaveLength(100);
    expect(
      postHashtags({ tag: { type: "Hashtag", name: "x".repeat(201) } }),
    ).toEqual([]);
  });

  it.each([
    undefined,
    null,
    "https://a.example/1",
    [],
    {},
    { tag: "#x" },
    { tag: [null, 5, "#x", ["#x"], { type: "Hashtag" }] },
    { tag: { type: "Hashtag", name: 5 } },
    { tag: { type: "Hashtag", name: "#" } },
  ])("finds none in %j", (object) => {
    expect(postHashtags(object as never)).toEqual([]);
  });
});
