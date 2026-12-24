import { describe, expect, it } from "vitest";

import { htmlToMarkdown, htmlToText, markdownToHtml } from "./markdown.js";
import { sanitizeStatusHtml } from "./sanitize.js";

const link = (href: string, label = href) =>
  `<a href="${href}" rel="nofollow noopener" target="_blank">${label}</a>`;

describe("markdownToHtml", () => {
  it.each([
    ["one\n\ntwo\n \n\nthree", "<p>one</p><p>two</p><p>three</p>"],
    ["one\r\ntwo", "<p>one<br>two</p>"],
    ["\n\n  \n", ""],
    [
      "**bold** and *italic*",
      "<p><strong>bold</strong> and <em>italic</em></p>",
    ],
    ["__bold__ _italic_", "<p><strong>bold</strong> <em>italic</em></p>"],
    ["***both***", "<p><em><strong>both</strong></em></p>"],
    ["**a *b* c**", "<p><strong>a <em>b</em> c</strong></p>"],
    ["snake_case_name 2 * 3 * 4", "<p>snake_case_name 2 * 3 * 4</p>"],
    ["**open", "<p>**open</p>"],
    ["*a **b* c**", "<p><em>a <em><em>b</em> c</em></em></p>"],
    ["\\*not\\* \\_it\\_ C:\\dir", "<p>*not* _it_ C:\\dir</p>"],
    ["- one\n- two *x*", "<ul><li>one</li><li>two <em>x</em></li></ul>"],
    ["1. one\n2. two", "<ol><li>one</li><li>two</li></ol>"],
    ["2024. A good year", "<p>2024. A good year</p>"],
    ["Likes:\n- tea", "<p>Likes:</p><ul><li>tea</li></ul>"],
    ["# not a heading", "<p># not a heading</p>"],
  ])("renders %j", (markdown, html) => {
    expect(markdownToHtml(markdown)).toBe(html);
  });

  it("links addresses, without the punctuation of the sentence", () => {
    expect(markdownToHtml("See https://a.example/x_y_z.")).toBe(
      `<p>See ${link("https://a.example/x_y_z")}.</p>`,
    );
    expect(markdownToHtml("(https://a.example/w_(d))")).toBe(
      `<p>(${link("https://a.example/w_(d)")})</p>`,
    );
    expect(markdownToHtml("<https://a.example/>")).toBe(
      `<p>${link("https://a.example/")}</p>`,
    );
    expect(markdownToHtml("**https://a.example/**")).toBe(
      `<p><strong>${link("https://a.example/")}</strong></p>`,
    );
    expect(
      markdownToHtml("[my *own* site](https://a.example/w_(d)?a=1&b=2)"),
    ).toBe(
      `<p>${link("https://a.example/w_(d)?a=1&amp;b=2", "my <em>own</em> site")}</p>`,
    );
  });

  it.each([
    "[x](javascript:alert(1))",
    "[x](data:text/html,1)",
    "[x](//evil.example)",
    "[x](https://user:pw@a.example/)",
    "[x](mailto:me@a.example)",
    "<javascript:alert(1)>",
  ])("does not link %s", (markdown) => {
    expect(markdownToHtml(markdown)).not.toContain("<a");
  });

  it("keeps typed HTML as text, also inside links and lists", () => {
    const attacks = [
      "<script>alert(1)</script>",
      '<img src=x onerror="alert(1)">',
      '[<img src=x onerror=alert(1)>](https://a.example/"onclick="x)',
      'https://a.example/"onmouseover="alert(1)',
      "- <b onclick=x>*y*</b>",
      "**<a href='javascript:x'>**",
      "&lt;script&gt;",
    ];
    for (const attack of attacks) {
      const html = markdownToHtml(attack);
      expect(html).not.toMatch(/<(?!\/?(p|br|a|strong|em|ul|ol|li)\b)/);
      expect(html).not.toMatch(/<(?!a )[a-z]+ /);
      // Only the three attributes that this module writes.
      for (const [tag] of html.matchAll(/<a [^>]*>/g)) {
        expect(tag).toMatch(
          /^<a href="https?:[^"]*" rel="nofollow noopener" target="_blank">$/,
        );
      }
      // The client API's own allowlist finds nothing to remove.
      expect(sanitizeStatusHtml(html)).toBe(html);
    }
  });

  it("stays fast on hostile input", () => {
    const started = Date.now();
    for (const unit of ["*a", "[", "[a](", "_*", "https://a.example/)", "\\"]) {
      markdownToHtml(unit.repeat(2_000 / unit.length));
    }
    for (const unit of ["<!--", "<a ", "<p>", "&#", "<script>"]) {
      htmlToMarkdown(unit.repeat(20_000));
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("htmlToText", () => {
  it.each([
    ["<p>One<br>two</p><p>three</p>", "One\ntwo\nthree"],
    ['Hi <a href="https://a.example">@<b>you</b></a> &amp; me', "Hi @you & me"],
    ["&lt;script&gt; 1 < 2", "<script> 1 < 2"],
    ["a<script>alert(1)</script><!-- <p>x</p> -->b<!-- c", "ab"],
    ["  much\n\n   space&nbsp; ", "much space"],
    ["", ""],
  ])("reads %j", (html, text) => {
    expect(htmlToText(html)).toBe(text);
  });
});

describe("htmlToMarkdown", () => {
  it.each([
    ["<p>one</p><p>two<br />three</p>", "one\n\ntwo\nthree"],
    ["<p>Don’t &amp; &#39;x&#39; &lt;b&gt;</p>", "Don’t & 'x' <b>"],
    ["<p><strong>b</strong> <i>i</i></p>", "**b** *i*"],
    ["plain\n text", "plain text"],
    ["<p>a * b [c] snake_case _x_</p>", "a \\* b \\[c] snake_case \\_x\\_"],
    ["<p>- not a list<br>1. nor this</p>", "\\- not a list\n1\\. nor this"],
    ["<ul><li>one</li><li>two</li></ul><p>x</p>", "- one\n- two\n\nx"],
    ["<ol><li><p>one</p></li><li>two</li></ol>", "1. one\n2. two"],
    [
      '<p><a href="https://a.example/">my site</a></p>',
      "[my site](https://a.example/)",
    ],
    [
      '<p><a href="https://a.example/x"><span class="invisible">https://</span>a.example/x</a></p>',
      "https://a.example/x",
    ],
    ['<a href="javascript:x">y</a>', "y"],
    ["<!-- c --><style>p{}</style><p>x</p>", "x"],
    ["<p>Hi</p><!-- old: <b>secret</b> -->", "Hi"],
    ["<p>Hi</p><!-- a > b --><p>x</p>", "Hi\n\nx"],
    ["<p>Hi</p><!-- no end <p>x</p>", "Hi"],
    ["<p>1 < 2 <!- x</p>", "1 < 2 <!- x"],
    ["", ""],
  ])("reads %j", (html, markdown) => {
    expect(htmlToMarkdown(html)).toBe(markdown);
  });

  it("gives back the same profile when nothing is changed", () => {
    for (const html of [
      "<p>Engineer at A &amp; B.</p><p>Don’t hate the tool; hate the system.</p>",
      "<p>one<br>two</p>",
      "<p>a * b _c_ [d](e) \\ 1. x</p>",
      "<p>- a<br>+ b<br>1. c</p>",
      "<p><strong>b</strong> <em>i</em></p><ul><li>x</li><li>y</li></ul>",
      `<p>${link("https://a.example/")} ${link("https://b.example/c", "text")}</p>`,
    ]) {
      expect(markdownToHtml(htmlToMarkdown(html))).toBe(html);
    }
  });
});
