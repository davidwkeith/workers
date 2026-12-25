import { describe, expect, it } from "vitest";

import {
  hashtags,
  htmlToText,
  mentionedHandles,
  textToHtml,
} from "./compose.js";

const none = new Map();
const mentions = new Map([
  [
    "alice@friend.example",
    {
      actor: "https://friend.example/users/alice",
      url: "https://friend.example/@alice",
    },
  ],
]);
const ALICE =
  '<span class="h-card"><a href="https://friend.example/@alice" class="u-url mention">@<span>Alice</span></a></span>';
const link = (url: string) =>
  `<a href="${url}" rel="nofollow noopener">${url}</a>`;

describe("textToHtml", () => {
  it("escapes markup and keeps paragraphs and line breaks", () => {
    expect(textToHtml('a <b> & "c"\nd\r\n\r\n\ne', none)).toBe(
      "<p>a &lt;b&gt; &amp; &quot;c&quot;<br>d</p><p>e</p>",
    );
  });

  it("links a resolved mention, and leaves any other as text", () => {
    expect(
      textToHtml("@Alice@friend.example, hi @bob@gone.example.", mentions),
    ).toBe(`<p>${ALICE}, hi @bob@gone.example.</p>`);
  });

  it.each([
    ["see https://a.example/x?a=1.", "https://a.example/x?a=1", "."],
    ["(https://a.example/x)", "https://a.example/x", ")"],
    ["https://a.example/x_(y)", "https://a.example/x_(y)", ""],
    ["https://a.example/@Alice@friend.example#top", undefined, ""],
  ])("links the address in %s", (text, url, rest) => {
    const address = url ?? text;
    const html = textToHtml(text, mentions);
    expect(html).toContain(link(address) + rest + "</p>");
    expect(html).not.toContain("mention");
  });

  it("cannot be made to break out of an attribute", () => {
    expect(textToHtml(`https://a.example/"onclick="x`, none)).toBe(
      `<p>${link("https://a.example/")}&quot;onclick=&quot;x</p>`,
    );
  });
});

describe("mentionedHandles and hashtags", () => {
  const text =
    "@Alice@friend.example @alice@FRIEND.example mail@a.example @local #Web #web #2026 #a1 a#b https://a.example/#c";

  it("finds each full handle once", () => {
    expect(mentionedHandles(text)).toEqual(["alice@friend.example"]);
  });

  it("finds each hashtag once, but no number or fragment", () => {
    expect(hashtags(text)).toEqual(["Web", "a1"]);
  });
});

describe("htmlToText", () => {
  const tag = (name: string) => ({ type: "Mention", href: "x", name });

  it("gives back the text that the HTML was made from", () => {
    const text =
      'a <b> &amp; & "c"\nd\n\n@alice@friend.example #x https://a.example/?b&c.';
    expect(
      htmlToText(textToHtml(text, mentions), [
        tag("@alice@friend.example"),
        { type: "Hashtag", name: "#x" },
      ]),
    ).toBe(text);
  });

  it("takes the server of a mention from the tags, by the link", () => {
    const html = `<p>${ALICE}</p>`;
    const other = tag("@alice@other.example");
    expect(htmlToText(html, [other, tag("@alice@friend.example")])).toBe(
      "@alice@friend.example",
    );
    // A profile page can be on another host than the handle.
    expect(htmlToText(html, other)).toBe("@alice@other.example");
    expect(htmlToText(html)).toBe("@Alice");
  });
});
