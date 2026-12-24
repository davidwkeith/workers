import { describe, expect, it } from "vitest";

import { htmlToLines, toPost } from "./remote-post.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const BOB = "https://friend.example/users/bob";
const post = (fields: object = {}) =>
  toPost({ id: `${BOB}/1`, type: "Note", attributedTo: BOB, ...fields });

describe("toPost", () => {
  it("reads who can see the post", () => {
    expect(post({ to: PUBLIC })?.widest).toBe("public");
    expect(post({ cc: [PUBLIC] })?.widest).toBe("unlisted");
    expect(post({ to: [`${BOB}/followers`] })?.widest).toBe("direct");
    expect(post()?.widest).toBe("direct");
    expect(post({ to: ["as:Public"], audience: "Public" })).toEqual(
      post({ to: PUBLIC }),
    );
    expect(post({ cc: "Public" })?.widest).toBe("unlisted");
  });

  it("knows a post for the owner's followers only when told who they are", () => {
    const to = [`${BOB}/followers`];
    const own = (fields: object) =>
      toPost(
        { id: `${BOB}/1`, type: "Note", attributedTo: BOB, ...fields },
        to[0],
      );
    expect(own({ to })?.widest).toBe("private");
    expect(own({ to: [PUBLIC], cc: to })?.widest).toBe("public");
    expect(own({ to: [BOB] })?.widest).toBe("direct");
  });

  it("reads the accounts that it mentions", () => {
    const mention = { type: "Mention", name: "@eve@e.example", href: "e:1" };
    const tag = [
      mention,
      { ...mention, name: "@eve" },
      { type: "Hashtag", name: "#a" },
      null,
    ];
    const mentions = [{ handle: "@eve@e.example", id: "e:1" }];
    expect(post({ tag })?.mentions).toEqual(mentions);
    expect(post({ tag: mention })?.mentions).toEqual(mentions);
    expect(post()?.mentions).toEqual([]);
  });

  it("takes the first author on the post's own server", () => {
    const attributedTo = [
      "https://other.example/users/eve",
      { type: "Person", id: BOB },
      `${BOB}2`,
    ];
    expect(post({ attributedTo })?.author).toBe(BOB);
    expect(post({ attributedTo: attributedTo[0] })).toBeNull();
    expect(post({ attributedTo: undefined })).toBeNull();
  });

  it("knows a community, a poll and a content warning", () => {
    const group = "https://friend.example/c/bread";
    expect(
      post({
        type: ["Question"],
        audience: group,
        summary: "Food",
      }),
    ).toMatchObject({ audience: group, isPoll: true, warning: "Food" });
    expect(post({ summary: "Food" })?.warning).toBe("Food");
    expect(post({ summary: "" })?.warning).toBeUndefined();
    const article = { type: "Article", summary: "In short" };
    expect(post(article)?.warning).toBeUndefined();
    expect(post({ ...article, sensitive: true })?.warning).toBe("In short");
  });

  it("is not for an activity, a list or a deleted post", () => {
    for (const type of [
      "Create",
      "OrderedCollection",
      "Tombstone",
      undefined,
    ]) {
      expect(post({ type })).toBeNull();
    }
  });
});

describe("htmlToLines", () => {
  it.each([
    ["<p>one<br/>two</p><p>three</p>", ["one", "two", "three"]],
    ['<a href="https://x.example">li<b>nk</b></a>', ["link"]],
    [
      "&lt;b&gt; &amp;lt; &#39;&#x27; &unknown; &#x110000;",
      ["<b> &lt; '' &unknown; &#x110000;"],
    ],
    ["cut <a href=", ["cut"]],
    ["", []],
  ])("reads %j", (html, lines) => {
    expect(htmlToLines(html)).toEqual(lines);
  });

  it("cuts a long text", () => {
    expect(htmlToLines("x".repeat(600))).toEqual([`${"x".repeat(500)}…`]);
  });
});
