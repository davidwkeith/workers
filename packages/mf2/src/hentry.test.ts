import { describe, expect, it } from "vitest";

import { parseHEntries } from "./hentry.js";

describe("parseHEntries", () => {
  it("extracts h-entry properties with a nested author h-card", async () => {
    const html = `
      <div class="h-feed">
        <article class="h-entry">
          <h1 class="p-name">Hello World</h1>
          <a class="u-url" href="/post/1">permalink</a>
          <time class="dt-published" datetime="2026-03-01T10:00:00Z">Mar 1</time>
          <div class="e-content">Body <em>text</em> here</div>
          <a class="p-category" href="/t/x">x</a>
          <span class="p-category">y</span>
          <div class="p-author h-card">
            <a class="u-url" href="https://author.example/">
              <span class="p-name">The Author</span>
            </a>
            <img class="u-photo" src="/avatar.png"/>
          </div>
        </article>
        <article class="h-entry">
          <a class="u-like-of" href="https://liked.example/post"></a>
          <a class="u-in-reply-to" href="https://reply.example/post"></a>
        </article>
      </div>`;
    const entries = await parseHEntries(html, "https://author.example/");
    expect(entries).toHaveLength(2);

    const [first, second] = entries;
    expect(first?.name).toBe("Hello World");
    expect(first?.url).toBe("https://author.example/post/1");
    expect(first?.published).toBe("2026-03-01T10:00:00Z");
    expect(first?.content?.text).toContain("Body");
    expect(first?.category).toEqual(["x", "y"]);
    expect(first?.author?.name).toBe("The Author");
    expect(first?.author?.url).toBe("https://author.example/");
    expect(first?.author?.photo).toBe("https://author.example/avatar.png");

    // The second entry is a like + reply with no name; it still gets an id.
    expect(second?._id).toBeTruthy();
    expect(second?.["like-of"]).toBe("https://liked.example/post");
    expect(second?.["in-reply-to"]).toBe("https://reply.example/post");
  });

  it("returns [] when there is no h-entry", async () => {
    expect(
      await parseHEntries("<p>nothing here</p>", "https://x.example/"),
    ).toEqual([]);
    expect(await parseHEntries("", "https://x.example/")).toEqual([]);
  });

  it("falls back to a hashed id when an entry has no url", async () => {
    const html = `<div class="h-entry"><p class="p-name">No link</p></div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.url).toBeUndefined();
    expect(entry?._id).toBeTruthy();
  });

  it("extracts u-repost-of and u-bookmark-of, resolved against the base", async () => {
    const html = `
      <div class="h-entry">
        <a class="u-repost-of" href="/reposted">repost</a>
      </div>
      <div class="h-entry">
        <a class="u-bookmark-of" href="https://bookmarked.example/post">bm</a>
      </div>`;
    const [repost, bookmark] = await parseHEntries(
      html,
      "https://source.example/",
    );
    expect(repost?.["repost-of"]).toBe("https://source.example/reposted");
    expect(bookmark?.["bookmark-of"]).toBe("https://bookmarked.example/post");
  });

  it("captures e-content inner HTML alongside the text", async () => {
    const html = `
      <div class="h-entry">
        <div class="e-content"><p>Nice <em>post</em> &amp; thanks!</p><img src="/pic.png"></div>
      </div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    // Plain-text properties are entity-decoded; the HTML capture stays
    // encoded as written.
    expect(entry?.content?.text).toBe("Nice post & thanks!");
    expect(entry?.content?.html).toBe(
      '<p>Nice <em>post</em> &amp; thanks!</p><img src="/pic.png">',
    );
  });

  it("decodes entities in attribute-valued and text-valued properties", async () => {
    const html = `
      <div class="h-entry">
        <a class="u-in-reply-to" href="https://t.example/?a=1&amp;b=2">re</a>
        <p class="p-name">O&#39;Brien &amp; friends</p>
      </div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.["in-reply-to"]).toBe("https://t.example/?a=1&b=2");
    expect(entry?.name).toBe("O'Brien & friends");
  });

  it("does not double-escape raw attribute values in the HTML capture", async () => {
    const html =
      `<div class="h-entry"><div class="e-content">` +
      `<a href="https://t.example/?a=1&amp;b=2">x</a></div></div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.content?.html).toBe(
      '<a href="https://t.example/?a=1&amp;b=2">x</a>',
    );
  });

  it("keeps the first e-content and does not leak markup across entries", async () => {
    const html = `
      <div class="h-entry">
        <div class="e-content">first</div>
        <div class="e-content"><b>second</b></div>
      </div>
      <div class="h-entry">
        <div class="e-content">other entry</div>
      </div>`;
    const [first, second] = await parseHEntries(html, "https://x.example/");
    expect(first?.content?.text).toBe("first");
    expect(first?.content?.html).toBe("first");
    expect(second?.content?.text).toBe("other entry");
    expect(second?.content?.html).toBe("other entry");
  });

  it("reads every property class of an element", async () => {
    const html = `
      <div class="h-entry">
        <a class="p-name u-url" href="/note/1">A note</a>
        <img class="u-photo u-featured" src="/pic.jpg">
      </div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.name).toBe("A note");
    expect(entry?.url).toBe("https://x.example/note/1");
    expect(entry?.photo).toEqual(["https://x.example/pic.jpg"]);
  });

  it("keeps the properties of a reply context out of the entry", async () => {
    const html = `
      <div class="h-entry">
        <div class="u-in-reply-to h-cite">
          <a class="p-author h-card" href="https://other.example/">Other</a>
          <a class="p-name u-url" href="https://other.example/post">Their post</a>
          <blockquote class="e-content">Their words</blockquote>
        </div>
        <p class="e-content">My reply</p>
        <a class="u-url" href="/reply/1">permalink</a>
      </div>`;
    const [entry, ...rest] = await parseHEntries(html, "https://x.example/");
    expect(rest).toEqual([]);
    expect(entry?.["in-reply-to"]).toBe("https://other.example/post");
    expect(entry?.url).toBe("https://x.example/reply/1");
    expect(entry?.content?.text).toBe("My reply");
    expect(entry?.name).toBeUndefined();
    expect(entry?.author).toBeUndefined();
  });

  it("does not take a tagged person for the author", async () => {
    const html = `
      <div class="h-entry">
        <p class="e-content">With
          <span class="u-category h-card"><a class="p-name u-url"
            href="https://friend.example/">Friend</a></span></p>
        <div class="p-author h-card"><span class="p-name">Me</span></div>
      </div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.author?.name).toBe("Me");
    expect(entry?.category).toEqual(["https://friend.example/"]);
    expect(entry?.content?.text).toMatch(/^With\s+Friend$/);
  });

  it("credits the p-author, not a person that the content mentions", async () => {
    const mention = `<div class="e-content">Hi <span class="h-card">
      <a class="p-name u-url" href="https://bob.example/">Bob</a></span></div>`;
    const bare = `<span class="h-card"><b class="p-name">Bare</b></span>`;
    const author = `<div class="p-author h-card"><b class="p-name">Me</b></div>`;
    const names = async (body: string) =>
      (
        await parseHEntries(
          `<div class="h-entry">${body}</div>`,
          "https://x.example/",
        )
      ).map((entry) => entry.author?.name);
    expect(await names(mention + author)).toEqual(["Me"]);
    expect(await names(mention)).toEqual([undefined]);
    expect(await names(mention + bare)).toEqual(["Bare"]);
    expect(await names(bare + author)).toEqual(["Me"]);
    expect(await names(author + author.replace("Me", "Two"))).toEqual(["Me"]);
  });

  it("takes the URL of a cited post from its own link", async () => {
    for (const property of ["in-reply-to", "like-of"] as const) {
      const cite = (extra: string, content: string) =>
        parseHEntries(
          `<div class="h-entry"><a class="u-${property} h-cite${extra}"
            href="https://o.example/1?a=1&amp;b=2">${content}</a></div>`,
          "https://x.example/",
        );
      for (const extra of ["", " u-url"]) {
        const [entry] = await cite(extra, "Orig");
        expect(entry?.[property]).toBe("https://o.example/1?a=1&b=2");
        expect(entry?.name).toBeUndefined();
      }
      // A `u-url` of its own is more exact than the link.
      const [own] = await cite(
        "",
        `<data class="u-url" value="">https://o.example/2</data>`,
      );
      expect(own?.[property]).toBe("https://o.example/2");
    }
  });

  it("does not take a utility class such as h-full for a root", async () => {
    const html = `
      <div class="h-entry"><div class="h-auto">
        <p class="p-name h-6">T</p>
        <a class="u-url h-auto" href="/p">link</a>
        <div class="e-content h-full">Hello</div>
      </div></div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.name).toBe("T");
    expect(entry?.url).toBe("https://x.example/p");
    expect(entry?.content?.text).toBe("Hello");
  });

  it("closes an element whose end tag is omitted", async () => {
    const html = `
      <div class="h-entry">
        <p class="p-name">T
        <div class="e-content"><p>One<p>Two
          <ul><li>a<ul><li>b<li>c</ul>d<li>e</ul></div>
        <ul><li class="p-category">x<li class="p-category">y</ul>
        <dl><dt>When<dd class="dt-published">2026-01-02<dt>Other<dd>z</dl>
        <table><tr><td class="p-category">z<td>no<tr><td>no</table>
      </div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.name).toBe("T");
    expect(entry?.category).toEqual(["x", "y", "z"]);
    expect(entry?.published).toBe("2026-01-02");
    expect(entry?.content?.html?.replace(/\s+/g, "")).toBe(
      "<p>One</p><p>Two</p>" +
        "<ul><li>a<ul><li>b</li><li>c</li></ul>d</li><li>e</li></ul>",
    );
  });

  it("uses p-summary as content only when there is no content", async () => {
    const html = `
      <div class="h-entry">
        <div class="e-content"><p class="p-summary">Short.</p> Long.</div>
      </div>
      <div class="h-entry"><p class="p-summary">Only this.</p></div>`;
    const [both, summary] = await parseHEntries(html, "https://x.example/");
    expect(both?.content?.text).toBe("Short. Long.");
    expect(summary?.content).toEqual({ text: "Only this." });
  });

  it("reads past self-closed SVG elements", async () => {
    const html = `<div class="h-entry"><a class="u-url" href="/1"></a>
      <div class="e-content">a<svg class="p-name"><path d="M0"/></svg>b</div>
      <svg class="h-card"/><p class="p-name">T</p></div>`;
    const [entry] = await parseHEntries(html, "https://x.example/");
    expect(entry?.url).toBe("https://x.example/1");
    expect(entry?.content?.text).toBe("ab");
    expect(entry?.name).toBe("T");
  });

  it("limits the work for a page, whatever its markup", async () => {
    const classes = Array.from({ length: 5000 }, (_, i) => `e-x${i} p-name`);
    const entry = (inner: string) =>
      `<div class="h-entry"><a class="u-url" href="/1"></a>${inner}</div>`;
    const pages = [
      entry(`<p class="${classes.join(" ")}">T${"a<i>".repeat(10_000)}</p>`),
      entry(`<p class="p-name">T</p>${'<b class="p-x">'.repeat(50_000)}`),
      entry(
        `<p class="p-name">T</p>${'<b class="p-summary e-content">x'.repeat(50_000)}`,
      ),
      entry(`<p class="p-name">T</p>`) + "<div class=h-card>".repeat(50_000),
    ];
    for (const page of pages) {
      const start = Date.now();
      const entries = await parseHEntries(page, "https://x.example/");
      expect(Date.now() - start).toBeLessThan(2000);
      expect(JSON.stringify(entries).length).toBeLessThan(400_000);
    }
    const [first] = await parseHEntries(pages[3]!, "https://x.example/");
    expect(first?.name).toBe("T");
  });

  it("limits each value of an entry", async () => {
    const [entry] = await parseHEntries(
      `<div class="h-entry"><a class="u-url" href="/${"a".repeat(9000)}"></a>
        <p class="p-name">${"n".repeat(100_000)}</p>
        ${'<i class="p-category">c</i>'.repeat(200)}
        <div class="e-content"><b title="${"t".repeat(100_000)}">x</b><i>y</i></div></div>`,
      "https://x.example/",
    );
    expect(entry?.url).toBeUndefined();
    expect(entry?.name?.length).toBe(65_536);
    expect(entry?.category?.length).toBe(100);
    expect(entry?.content?.html).toBe("x<i>y</i>");
  });
});
