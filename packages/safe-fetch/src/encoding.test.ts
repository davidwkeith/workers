import { describe, it, expect } from "vitest";
import { readBodyCapped, readTextCapped } from "./body.js";
import { decodeText } from "./encoding.js";

/** The bytes of `text`, one for each character. */
const latin1 = (text: string) =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));

const HTML = "text/html";
/** “Café” in windows-1252. */
const CAFE = "\x93Caf\xe9\x94";
/** “日本” in Shift_JIS. */
const JAPAN = "\x93\xfa\x96\x7b";

describe("readTextCapped", () => {
  const headers = { "content-type": "text/html; charset=ISO-8859-1" };

  it("reads the encoding in the Content-Type header", async () => {
    const response = new Response(latin1(CAFE), { headers });
    expect(await readTextCapped(response)).toBe("“Café”");
  });

  it("has the limit of readBodyCapped", async () => {
    const response = new Response(latin1(CAFE), { headers });
    expect(await readTextCapped(response, 5)).toBeNull();
  });

  it("leaves readBodyCapped at UTF-8, whatever the charset says", async () => {
    const response = new Response("José", { headers });
    expect(await readBodyCapped(response)).toBe("José");
  });
});

describe("decodeText", () => {
  it("lets a byte order mark win over the header, and removes it", () => {
    const type = "text/html; charset=shift_jis";
    expect(decodeText(latin1("\xef\xbb\xbfCaf\xc3\xa9"), type)).toBe("Café");
    expect(decodeText(latin1("\xff\xfeC\0\xe9\0"), type)).toBe("Cé");
    expect(decodeText(latin1("\xfe\xff\0C\0\xe9"), type)).toBe("Cé");
  });

  it("lets the header win over the document", () => {
    const page = latin1(`<meta charset="utf-8">${JAPAN}`);
    expect(decodeText(page, 'text/html; charset="Shift_JIS"')).toContain(
      "日本",
    );
    const feed = latin1(`<?xml version="1.0" encoding="utf-8"?>${CAFE}`);
    expect(decodeText(feed, "text/xml;charset=latin1")).toContain("“Café”");
  });

  it.each([
    `<meta charset=shift_jis>`,
    `<META CHARSET = "Shift_JIS" />`,
    `<meta http-equiv="Content-Type" content="text/html; charset=x-sjis">`,
    `<meta content='text/html; charset="sjis"' http-equiv=content-type>`,
    `<!-- <meta charset="utf-8"> --><meta charset="shift_jis">`,
    `<!--><meta charset="shift_jis">`,
    `<html data-a="<meta charset=utf-8>"><meta charset="shift_jis">`,
    `<meta name="a" content="about charset=utf-8"><meta charset="shift_jis">`,
    `<meta charset="nonsense"><meta charset="shift_jis">`,
    `<script>'<meta charset="utf-8">'</script><meta charset="shift_jis">`,
    `<TEXTAREA rows=2><meta charset="utf-8"></textarea><meta charset="shift_jis">`,
    `<title>${"a".repeat(2000)}</title><meta charset="shift_jis">`,
    `<?xml version="1.0" encoding="shift_jis"?><html>`,
  ])("finds the name in the page: %s", (head) => {
    expect(decodeText(latin1(head + JAPAN), HTML)).toContain("日本");
  });

  it("does not look for the name after the head", () => {
    const head = `<title>${"a".repeat(2000)}</title></head>`;
    const page = latin1(`${head}<meta charset="shift_jis">${CAFE}`);
    expect(decodeText(page, HTML)).toContain("“Café”");
  });

  it("does not believe a page that is readable as ASCII and says UTF-16", () => {
    const page = latin1(`<meta charset="utf-16">Caf\xc3\xa9`);
    expect(decodeText(page, HTML)).toContain("Café");
  });

  it("reads a page without a name as UTF-8, or else as windows-1252", () => {
    expect(decodeText(latin1("<p>Caf\xc3\xa9"), HTML)).toBe("<p>Café");
    expect(decodeText(latin1(`<p>${CAFE}`), HTML)).toBe("<p>“Café”");
    const unknown = "text/html; charset=nonsense";
    expect(decodeText(latin1(`<p>${CAFE}`), unknown)).toBe("<p>“Café”");
  });

  it.each(["application/rss+xml", "text/xml", "text/plain", "", null])(
    "reads the encoding in an XML declaration: %s",
    (type) => {
      const feed = latin1(
        `<?xml version="1.0" encoding='ISO-8859-1'?><rss>${CAFE}</rss>`,
      );
      expect(decodeText(feed, type)).toContain("<rss>“Café”</rss>");
    },
  );

  it("reads XML without a name as UTF-8", () => {
    const feed = latin1(`<?xml version="1.0"?><rss>Caf\xc3\xa9</rss>`);
    expect(decodeText(feed, "text/xml")).toContain("Café");
    expect(decodeText(latin1("Caf\xe9"), "text/xml")).toBe("Caf\ufffd");
  });

  it.each([
    "application/json; charset=iso-8859-1",
    "application/activity+json; charset=iso-8859-1",
    "application/x-www-form-urlencoded; charset=iso-8859-1",
  ])("reads %s as UTF-8", (type) => {
    expect(decodeText(latin1('"Caf\xc3\xa9"'), type)).toBe('"Café"');
  });

  it("reads a large page with no end in a short time", () => {
    const started = Date.now();
    for (const piece of [
      "<",
      "<!--",
      "<a ",
      "<meta ",
      '<a b="',
      "<script>",
      "<?xml ",
    ]) {
      decodeText(latin1(piece.repeat(300_000)), HTML);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
