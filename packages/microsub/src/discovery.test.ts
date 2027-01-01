import { describe, expect, it, vi } from "vitest";

import { discoverFeed, fetchFeed } from "./discovery.js";
import type { FetchLike } from "@dwk/safe-fetch";

const JSON_FEED = JSON.stringify({
  version: "https://jsonfeed.org/version/1.1",
  items: [{ id: "1", url: "https://blog.example/1", title: "One" }],
});

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><title>A</title><link href="https://blog.example/a"/><id>a</id></entry>
</feed>`;

function jsonResponse(
  body: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/feed+json", ...headers },
  });
}

describe("discoverFeed", () => {
  it("parses a direct JSON feed", async () => {
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(JSON_FEED));
    const result = await discoverFeed("https://blog.example/feed.json", {
      fetch: doFetch,
    });
    expect(result?.feedUrl).toBe("https://blog.example/feed.json");
    expect(result?.entries).toHaveLength(1);
  });

  it("parses a direct Atom feed sniffed from its body", async () => {
    const doFetch: FetchLike = vi.fn(
      async () =>
        new Response(ATOM, {
          status: 200,
          headers: { "content-type": "text/xml" },
        }),
    );
    const result = await discoverFeed("https://blog.example/atom", {
      fetch: doFetch,
    });
    expect(result?.entries).toHaveLength(1);
  });

  it("cleans the entries of each feed format", async () => {
    const HTML =
      '<p onclick="x()">Hello <a href="/more">more</a></p><script>x()</script>';
    const xml = HTML.replaceAll("<", "&lt;").replaceAll('"', "&quot;");
    const bodies = [
      JSON.stringify({
        version: "https://jsonfeed.org/version/1.1",
        items: [{ id: "1", url: "javascript:x()", content_html: HTML }],
      }),
      `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a</id>
        <link href="javascript:x()"/><content type="html">${xml}</content></entry></feed>`,
      `<rss version="2.0"><channel><item><guid>a</guid>
        <link>javascript:x()</link><description>${xml}</description></item></channel></rss>`,
    ];
    for (const body of bodies) {
      const doFetch: FetchLike = vi.fn(async () =>
        jsonResponse(body, {
          "content-type": body.startsWith("{")
            ? "application/feed+json"
            : "text/xml",
        }),
      );
      for (const result of [
        await discoverFeed("https://blog.example/feed", { fetch: doFetch }),
        await fetchFeed("https://blog.example/feed", { fetch: doFetch }),
      ]) {
        const [entry] = result!.entries!;
        expect(entry).not.toHaveProperty("url");
        expect(JSON.stringify(entry)).not.toMatch(/onclick|script|x\(\)/);
        expect(entry!.content?.html ?? entry!.summary).toContain(
          'href="https://blog.example/more"',
        );
      }
    }
  });

  it.each([
    [
      "JSON Feed",
      JSON.stringify({
        version: "https://jsonfeed.org/version/1.1",
        items: [{ id: "1", content_text: "x", summary: "Use <T> & Vec<u8>" }],
      }),
      "Use <T> & Vec<u8>",
    ],
    [
      "Atom text",
      `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a</id><content>x</content>
        <summary>How the &lt;script> tag works, if a &lt; b</summary></entry></feed>`,
      "How the <script> tag works, if a < b",
    ],
    [
      "Atom HTML",
      `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a</id><content>x</content>
        <summary type="html">&lt;p>One &amp;lt;T>&lt;/p>&lt;p>Two&lt;/p>&lt;script>x&lt;/script></summary>
        </entry></feed>`,
      "One <T>\nTwo",
    ],
    [
      "RSS",
      `<rss version="2.0"><channel><item><guid>a</guid><content:encoded>x</content:encoded>
        <description>A &lt;b onclick="x()">bold&lt;/b> &amp;amp; short &lt;br/>text</description>
        </item></channel></rss>`,
      "A bold & short \ntext",
    ],
  ])("gives the summary of %s as plain text", async (_name, body, summary) => {
    const doFetch: FetchLike = vi.fn(async () =>
      jsonResponse(body, {
        "content-type": body.startsWith("{")
          ? "application/feed+json"
          : "text/xml",
      }),
    );
    const result = await fetchFeed("https://blog.example/feed", {
      fetch: doFetch,
    });
    const [entry] = result!.entries!;
    expect(entry!.summary).toBe(summary);
    expect(entry).not.toHaveProperty("summaryIsHtml");
  });

  it("follows a declared alternate feed link from an HTML page", async () => {
    const html = `<html><head>
      <link rel="alternate" type="application/feed+json" href="/feed.json"/>
    </head><body></body></html>`;
    const doFetch: FetchLike = vi.fn(async (url: string) => {
      if (url.endsWith("/feed.json")) return jsonResponse(JSON_FEED);
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const result = await discoverFeed("https://blog.example/", {
      fetch: doFetch,
    });
    expect(result?.feedUrl).toBe("https://blog.example/feed.json");
    expect(result?.entries).toHaveLength(1);
  });

  it("falls back to h-feed when an HTML page declares no feed link", async () => {
    const html = `<html><body><div class="h-entry">
      <a class="u-url" href="/p/1"></a><h1 class="p-name">Note</h1>
    </div></body></html>`;
    const doFetch: FetchLike = vi.fn(
      async () =>
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const result = await discoverFeed("https://blog.example/", {
      fetch: doFetch,
    });
    expect(result?.feedUrl).toBe("https://blog.example/");
    expect(result?.entries[0]?.name).toBe("Note");
  });

  it("returns null when the target is unreachable or has no feed", async () => {
    const reject: FetchLike = vi.fn(async () => {
      throw new Error("network");
    });
    expect(
      await discoverFeed("https://blog.example/", { fetch: reject }),
    ).toBeNull();

    const empty: FetchLike = vi.fn(
      async () =>
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(
      await discoverFeed("https://blog.example/", { fetch: empty }),
    ).toBeNull();
  });

  it("accepts a feed body between 2 MB and 4 MB (local cap, not @dwk/safe-fetch's 2 MB default)", async () => {
    const filler = " ".repeat(2.5 * 1024 * 1024 - JSON_FEED.length - 20);
    const bigJson = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      items: [{ id: "1", url: "https://blog.example/1", title: "One" }],
      _pad: filler,
    });
    expect(bigJson.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(bigJson.length).toBeLessThan(4 * 1024 * 1024);
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(bigJson));
    const result = await discoverFeed("https://blog.example/feed.json", {
      fetch: doFetch,
    });
    expect(result?.feedUrl).toBe("https://blog.example/feed.json");
    expect(result?.entries).toHaveLength(1);
  });

  it("returns null for a blocked (SSRF) host", async () => {
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(JSON_FEED));
    expect(
      await discoverFeed("http://127.0.0.1/feed", { fetch: doFetch }),
    ).toBeNull();
    expect(doFetch).not.toHaveBeenCalled();
  });
});

describe("fetchFeed", () => {
  it("sends conditional headers and reports 304", async () => {
    const doFetch: FetchLike = vi.fn(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("if-none-match")).toBe('"abc"');
      expect(headers.get("if-modified-since")).toBe(
        "Mon, 01 Jan 2026 00:00:00 GMT",
      );
      return new Response(null, { status: 304 });
    });
    const result = await fetchFeed(
      "https://blog.example/feed.json",
      { fetch: doFetch },
      { etag: '"abc"', lastModified: "Mon, 01 Jan 2026 00:00:00 GMT" },
    );
    expect(result?.notModified).toBe(true);
    expect(result?.entries).toEqual([]);
  });

  it("parses entries and surfaces validators on a 200", async () => {
    const doFetch: FetchLike = vi.fn(async () =>
      jsonResponse(JSON_FEED, { etag: '"v2"', "last-modified": "later" }),
    );
    const result = await fetchFeed("https://blog.example/feed.json", {
      fetch: doFetch,
    });
    expect(result?.notModified).toBe(false);
    expect(result?.entries).toHaveLength(1);
    expect(result?.etag).toBe('"v2"');
    expect(result?.lastModified).toBe("later");
  });

  it("accepts a feed body between 2 MB and 4 MB (local cap, not @dwk/safe-fetch's 2 MB default)", async () => {
    const filler = " ".repeat(2.5 * 1024 * 1024 - JSON_FEED.length - 20);
    const bigJson = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      items: [{ id: "1", url: "https://blog.example/1", title: "One" }],
      _pad: filler,
    });
    expect(bigJson.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(bigJson.length).toBeLessThan(4 * 1024 * 1024);
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(bigJson));
    const result = await fetchFeed("https://blog.example/feed.json", {
      fetch: doFetch,
    });
    expect(result?.notModified).toBe(false);
    expect(result?.entries).toHaveLength(1);
  });

  it("returns null on a non-2xx response", async () => {
    const doFetch: FetchLike = vi.fn(
      async () => new Response("nope", { status: 500 }),
    );
    expect(
      await fetchFeed("https://blog.example/feed.json", { fetch: doFetch }),
    ).toBeNull();
  });

  it("parses an h-feed when the feed URL serves HTML", async () => {
    const html = `<div class="h-entry"><a class="u-url" href="/x"></a><p class="p-name">X</p></div>`;
    const doFetch: FetchLike = vi.fn(
      async () =>
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    const result = await fetchFeed("https://blog.example/notes", {
      fetch: doFetch,
    });
    expect(result?.entries[0]?.name).toBe("X");
  });

  it("keeps the accents of a feed or page that is not UTF-8", async () => {
    const title = async (body: string, type: string) => {
      const bytes = Uint8Array.from(body, (c) => c.charCodeAt(0));
      const doFetch: FetchLike = async () =>
        new Response(bytes, { headers: { "content-type": type } });
      const result = await fetchFeed("https://blog.example/feed", {
        fetch: doFetch,
      });
      return result?.entries[0]?.name;
    };
    const rss =
      `<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel>` +
      `<item><guid>a</guid><title>\x93Caf\xe9\x94</title></item></channel></rss>`;
    expect(await title(rss, "application/rss+xml")).toBe("“Café”");
    const page =
      `<meta charset="shift_jis"><div class="h-entry">` +
      `<a class="u-url" href="/x"></a><p class="p-name">\x93\xfa\x96\x7b</p></div>`;
    expect(await title(page, "text/html")).toBe("日本");
  });
});

describe("fetchAllowedHosts (local-dev opt-in, issue #257)", () => {
  it("fetches a loopback feed when its host is allowlisted", async () => {
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(JSON_FEED));
    const result = await fetchFeed("http://localhost:4321/feed.json", {
      fetch: doFetch,
      fetchAllowedHosts: ["localhost:4321"],
    });
    expect(result?.entries.length).toBeGreaterThan(0);
  });

  it("still blocks a loopback feed the allowlist does not name", async () => {
    const doFetch: FetchLike = vi.fn(async () => jsonResponse(JSON_FEED));
    const result = await fetchFeed("http://127.0.0.1/feed.json", {
      fetch: doFetch,
      fetchAllowedHosts: ["localhost:4321"],
    });
    expect(result).toBeNull();
    expect(doFetch).not.toHaveBeenCalled();
  });
});
