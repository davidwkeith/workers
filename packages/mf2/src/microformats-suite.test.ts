/**
 * The h-entry part of the microformats test suite
 * (https://github.com/microformats/tests, commit d49f5d7, CC0 1.0).
 *
 * The suite expects the canonical microformats2 JSON. This package gives JF2 with
 * a documented set of properties (spec/packages/mf2.md), so `suite` holds the
 * values that the suite expects for those properties. Where this package leaves
 * something out on purpose, `differs` says what and why, and `gives` pins it.
 */

import { describe, expect, it } from "vitest";

import { parseHEntries } from "./hentry.js";
import type { Jf2Entry } from "./jf2.js";

type Expected = Partial<Omit<Jf2Entry, "_id" | "type">>;

interface Case {
  readonly name: string;
  readonly base?: string;
  readonly html: string;
  /** What the suite expects, for the properties that JF2 output has. */
  readonly suite: readonly Expected[];
  readonly differs?: string;
  /** What this package gives, where it differs. */
  readonly gives?: readonly Expected[];
}

const CASES: readonly Case[] = [
  {
    name: "microformats-v2/h-entry/encoding",
    html: `<div class="h-entry">
    <div class="p-name e-content">x&lt;y AT&amp;T &lt;b&gt;NotBold&lt;/b&gt; <b>Bold</b></div>
</div>`,
    suite: [
      {
        name: "x<y AT&T <b>NotBold</b> Bold",
        content: {
          html: "x&lt;y AT&amp;T &lt;b&gt;NotBold&lt;/b&gt; <b>Bold</b>",
          text: "x<y AT&T <b>NotBold</b> Bold",
        },
      },
    ],
  },
  {
    name: "microformats-v2/h-entry/impliedname",
    html: `<article class="h-entry">
  <p>This should imply a p-name</p>
</article>

<article class="h-entry">
  <div class="p-content"><p>This should not imply a p-name since it has an p-* property.</p></div>
</article>

<article class="h-entry">
  <div class="e-content"><p>This should not imply a p-name since it has an e-* property.</p></div>
</article>

<article class="h-entry">
  <div class="u-like-of h-cite">
    <p>I really like <a class="p-name u-url" href="http://microformats.org/">Microformats</a></p>
  </div>
  <p>This should not imply a p-name since it has a nested microformat.</p>
</article>

<!-- additional implied p-name tests in h-card/impliedname.html -->`,
    suite: [
      { name: "This should imply a p-name" },
      {
        content: {
          text: "This should not imply a p-name since it has an p-* property.",
        },
      },
      {
        content: {
          html: "<p>This should not imply a p-name since it has an e-* property.</p>",
          text: "This should not imply a p-name since it has an e-* property.",
        },
      },
      { "like-of": "http://microformats.org/" },
    ],
    differs: "No implied properties, so the first entry has no name.",
    gives: [
      {},
      {
        content: {
          text: "This should not imply a p-name since it has an p-* property.",
        },
      },
      {
        content: {
          html: "<p>This should not imply a p-name since it has an e-* property.</p>",
          text: "This should not imply a p-name since it has an e-* property.",
        },
      },
      { "like-of": "http://microformats.org/" },
    ],
  },
  {
    name: "microformats-v2/h-entry/impliedvalue-nested",
    html: `<div class="h-entry">
      <div class="u-in-reply-to h-cite">
            <span class="p-author h-card">
                  <span class="p-name">Example Author</span>
                  <a class="u-url" href="http://example.com">Home</a>
            </span>
            <a class="p-name u-url" href="http://example.com/post">Example Post</a>
      </div>
</div>`,
    suite: [{ "in-reply-to": "http://example.com/post" }],
  },
  {
    name: "microformats-v2/h-entry/justahyperlink",
    html: `<a class="h-entry" href="http://microformats.org/2012/06/25/microformats-org-at-7">microformats.org at 7</a>`,
    suite: [
      {
        url: "http://microformats.org/2012/06/25/microformats-org-at-7",
        name: "microformats.org at 7",
      },
    ],
    differs: "No implied properties.",
    gives: [{}],
  },
  {
    name: "microformats-v2/h-entry/justaname",
    html: `<p class="h-entry">microformats.org at 7</p>`,
    suite: [{ name: "microformats.org at 7" }],
    differs: "No implied properties.",
    gives: [{}],
  },
  {
    name: "microformats-v2/h-entry/scriptstyletags",
    html: `<section class="h-entry">
     <span class="p-name">A post<script>x = 1</script><style>p {color: #fff};</style></span>
     <div class="e-content">text <strong>bold</strong><script>x = 1</script><style>strong {color: #fff};</style></span></div>
</section>`,
    suite: [
      {
        name: "A post",
        content: {
          html: "text <strong>bold</strong><script>x = 1</script><style>strong {color: #fff};</style>",
          text: "text bold",
        },
      },
    ],
  },
  {
    name: "microformats-v2/h-entry/summarycontent",
    html: `<meta charset="utf-8">
<div class="h-entry">
    <h1><a class="p-name u-url" href="http://microformats.org/2012/06/25/microformats-org-at-7">microformats.org at 7</a></h1>
    <div class="e-content">
        <p class="p-summary">Last week the microformats.org community 
            celebrated its 7th birthday at a gathering hosted by Mozilla in 
            San Francisco and recognized accomplishments, challenges, and 
            opportunities.</p>

        <p>The microformats tagline “humans first, machines second” 
            forms the basis of many of our 
            <a href="http://microformats.org/wiki/principles">principles</a>, and 
            in that regard, we’d like to recognize a few people and 
            thank them for their years of volunteer service </p>
    </div>  
    <p>Updated 
        <time class="dt-updated" datetime="2012-06-25T17:08:26">June 25th, 2012</time> by
        <a class="p-author h-card" href="http://tantek.com/">Tantek</a>
    </p>
</div>`,
    suite: [
      {
        url: "http://microformats.org/2012/06/25/microformats-org-at-7",
        name: "microformats.org at 7",
        content: {
          html: '<p class="p-summary">Last week the microformats.org community \n            celebrated its 7th birthday at a gathering hosted by Mozilla in \n            San Francisco and recognized accomplishments, challenges, and \n            opportunities.</p>\n\n        <p>The microformats tagline “humans first, machines second” \n            forms the basis of many of our \n            <a href="http://microformats.org/wiki/principles">principles</a>, and \n            in that regard, we’d like to recognize a few people and \n            thank them for their years of volunteer service </p>',
          text: "Last week the microformats.org community \n            celebrated its 7th birthday at a gathering hosted by Mozilla in \n            San Francisco and recognized accomplishments, challenges, and \n            opportunities.\n\n        The microformats tagline “humans first, machines second” \n            forms the basis of many of our \n            principles, and \n            in that regard, we’d like to recognize a few people and \n            thank them for their years of volunteer service",
        },
        author: { type: "card", name: "Tantek", url: "http://tantek.com/" },
      },
    ],
    differs:
      "No implied properties, so an h-card with only text has no name or URL.",
    gives: [
      {
        url: "http://microformats.org/2012/06/25/microformats-org-at-7",
        name: "microformats.org at 7",
        content: {
          html: '<p class="p-summary">Last week the microformats.org community \n            celebrated its 7th birthday at a gathering hosted by Mozilla in \n            San Francisco and recognized accomplishments, challenges, and \n            opportunities.</p>\n\n        <p>The microformats tagline “humans first, machines second” \n            forms the basis of many of our \n            <a href="http://microformats.org/wiki/principles">principles</a>, and \n            in that regard, we’d like to recognize a few people and \n            thank them for their years of volunteer service </p>',
          text: "Last week the microformats.org community \n            celebrated its 7th birthday at a gathering hosted by Mozilla in \n            San Francisco and recognized accomplishments, challenges, and \n            opportunities.\n\n        The microformats tagline “humans first, machines second” \n            forms the basis of many of our \n            principles, and \n            in that regard, we’d like to recognize a few people and \n            thank them for their years of volunteer service",
        },
      },
    ],
  },
  {
    name: "microformats-v2/h-entry/u-property",
    base: "http://example.com/",
    html: `<base href="http://example.com">
<div class="h-entry">
    <p class="p-name">microformats.org at 7</p>


    <p class="u-url">
      <span class="value-title" title="http://microformats.org/"> </span>
      Article permalink
    </p>
    <p class="u-url">
        <span class="value">http://microformats.org/</span> -
        <span class="value">2012/06/25/microformats-org-at-7</span>
    </p>

    <p><a class="u-url" href="http://microformats.org/2012/06/25/microformats-org-at-7">Article permalink</a></p>

    <img src="images/logo.gif" alt="company logos" usemap="#logomap" />
    <map name="logomap">
        <area class="u-url" shape="rect" coords="0,0,82,126" href="http://microformats.org/" alt="microformats.org" />
    </map>

    <img class="u-photo" src="images/logo.gif" alt="company logos" />

    <video class="u-photo" poster="posterimage.jpg">
        Sorry, your browser doesn't support embedded videos.
    </video>

    <object class="u-url" data="http://microformats.org/wiki/microformats2-parsing"></object>

    <abbr class="u-url" title="http://microformats.org/wiki/value-class-pattern">value-class-pattern</abbr>
    <data class="u-url" value="http://microformats.org/wiki/"></data>
    <p class="u-url">http://microformats.org/discuss</p>
</div>`,
    suite: [
      {
        url: "http://microformats.org/",
        name: "microformats.org at 7",
        photo: [
          "http://example.com/images/logo.gif",
          "http://example.com/posterimage.jpg",
        ],
      },
    ],
    differs:
      "No value-class pattern: the first u-url is an element with only text.",
    gives: [
      {
        url: "http://example.com/Article%20permalink",
        name: "microformats.org at 7",
        photo: [
          "http://example.com/images/logo.gif",
          "http://example.com/posterimage.jpg",
        ],
      },
    ],
  },
  {
    name: "microformats-v2/h-entry/urlincontent",
    base: "http://example.com/",
    html: `<div class="h-entry">
    <h1><a class="p-name">Expanding URLs within HTML content</a></h1>
    <div class="e-content">
        <ul>
            <li><a href="http://www.w3.org/">Should not change: http://www.w3.org/</a></li>
            <li><a href="http://example.com/">Should not change: http://example.com/</a></li>
            <li><a href="test.html">File relative: test.html = http://example.com/test.html</a></li>
            <li><a href="/test/test.html">Directory relative: /test/test.html = http://example.com/test/test.html</a></li>
            <li><a href="/test.html">Relative to root: /test.html = http://example.com/test.html</a></li>
        </ul>
        <img src="images/photo.gif" />
    </div>  
</div>`,
    suite: [
      {
        name: "Expanding URLs within HTML content",
        content: {
          html: '<ul>\n            <li><a href="http://www.w3.org/">Should not change: http://www.w3.org/</a></li>\n            <li><a href="http://example.com/">Should not change: http://example.com/</a></li>\n            <li><a href="http://example.com/test.html">File relative: test.html = http://example.com/test.html</a></li>\n            <li><a href="http://example.com/test/test.html">Directory relative: /test/test.html = http://example.com/test/test.html</a></li>\n            <li><a href="http://example.com/test.html">Relative to root: /test.html = http://example.com/test.html</a></li>\n        </ul>\n        <img src="http://example.com/images/photo.gif">',
          text: "Should not change: http://www.w3.org/\n            Should not change: http://example.com/\n            File relative: test.html = http://example.com/test.html\n            Directory relative: /test/test.html = http://example.com/test/test.html\n            Relative to root: /test.html = http://example.com/test.html\n        \n         http://example.com/images/photo.gif",
        },
      },
    ],
    differs:
      "The HTML is captured as written. sanitizeHtml resolves its links. An image adds no text.",
    gives: [
      {
        name: "Expanding URLs within HTML content",
        content: {
          html: '<ul>\n            <li><a href="http://www.w3.org/">Should not change: http://www.w3.org/</a></li>\n            <li><a href="http://example.com/">Should not change: http://example.com/</a></li>\n            <li><a href="test.html">File relative: test.html = http://example.com/test.html</a></li>\n            <li><a href="/test/test.html">Directory relative: /test/test.html = http://example.com/test/test.html</a></li>\n            <li><a href="/test.html">Relative to root: /test.html = http://example.com/test.html</a></li>\n        </ul>\n        <img src="images/photo.gif">',
          text: "Should not change: http://www.w3.org/\n            Should not change: http://example.com/\n            File relative: test.html = http://example.com/test.html\n            Directory relative: /test/test.html = http://example.com/test/test.html\n            Relative to root: /test.html = http://example.com/test.html",
        },
      },
    ],
  },
  {
    name: "microformats-mixed/h-entry/mixedroots",
    base: "http://aaronparecki.com/",
    html: `<!-- simplified version of http://aaronparecki.com/notes/2013/10/18/2/realtimeconf-mapattack -->
<base href="http://aaronparecki.com/" />

<div class="h-entry">
  <div class="h-card vcard author p-author">
    <img class="photo logo u-photo u-logo" src="https://aaronparecki.com/images/aaronpk.png" alt="Aaron Parecki"/>
    <a href="https://aaronparecki.com/" rel="author" class="u-url u-uid url">aaronparecki.com</a>
    <a class="p-name fn value" href="https://aaronparecki.com/">Aaron Parecki</a>
    <a href="https://plus.google.com/117847912875913905493" rel="author" class="google-profile">Aaron Parecki</a>
  </div>
  <div class="entry-content e-content p-name">Did you play
    <a href="http://twitter.com/playmapattack">@playmapattack</a>at
    <a href="/tag/realtimeconf">#<span class="p-category">realtimeconf</span></a>? Here is some more info about how we built it!
    <a href="http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/"><span class="protocol">http://</span>pdx.esri.com/blog/2013/10/17/introducting-mapattack/</a>
  </div>
</div>`,
    suite: [
      {
        name: "Did you play\n    @playmapattackat\n    #realtimeconf? Here is some more info about how we built it!\n    http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/",
        content: {
          html: 'Did you play\n    <a href="http://twitter.com/playmapattack">@playmapattack</a>at\n    <a href="http://aaronparecki.com/tag/realtimeconf">#<span class="p-category">realtimeconf</span></a>? Here is some more info about how we built it!\n    <a href="http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/"><span class="protocol">http://</span>pdx.esri.com/blog/2013/10/17/introducting-mapattack/</a>',
          text: "Did you play\n    @playmapattackat\n    #realtimeconf? Here is some more info about how we built it!\n    http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/",
        },
        author: {
          type: "card",
          name: "Aaron Parecki",
          url: "https://aaronparecki.com/",
          photo: "https://aaronparecki.com/images/aaronpk.png",
        },
        category: ["realtimeconf"],
      },
    ],
    differs:
      "The HTML is captured as written. sanitizeHtml resolves its links.",
    gives: [
      {
        name: "Did you play\n    @playmapattackat\n    #realtimeconf? Here is some more info about how we built it!\n    http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/",
        content: {
          html: 'Did you play\n    <a href="http://twitter.com/playmapattack">@playmapattack</a>at\n    <a href="/tag/realtimeconf">#<span class="p-category">realtimeconf</span></a>? Here is some more info about how we built it!\n    <a href="http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/"><span class="protocol">http://</span>pdx.esri.com/blog/2013/10/17/introducting-mapattack/</a>',
          text: "Did you play\n    @playmapattackat\n    #realtimeconf? Here is some more info about how we built it!\n    http://pdx.esri.com/blog/2013/10/17/introducting-mapattack/",
        },
        author: {
          type: "card",
          name: "Aaron Parecki",
          url: "https://aaronparecki.com/",
          photo: "https://aaronparecki.com/images/aaronpk.png",
        },
        category: ["realtimeconf"],
      },
    ],
  },
];

/** An entry without the fields that JF2 output adds. */
function properties(entry: Jf2Entry): Expected {
  const { _id, type, ...rest } = entry;
  expect(type).toBe("entry");
  expect(_id).not.toBe("");
  return rest;
}

describe("microformats test suite: h-entry", () => {
  it.each(CASES)("$name", async ({ base, html, suite, differs, gives }) => {
    const entries = await parseHEntries(html, base ?? "https://test.example/");
    expect(entries.map(properties)).toEqual(gives ?? suite);
    // A case that agrees with the suite must not claim a difference.
    if (differs) expect(gives).not.toEqual(suite);
  });
});
