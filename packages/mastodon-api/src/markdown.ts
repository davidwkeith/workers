/**
 * The small Markdown subset of an owner's bio, in both directions.
 *
 * Mastodon clients edit `source.note`, which is text, while a profile carries
 * HTML. {@link markdownToHtml} renders what the owner typed, and
 * {@link htmlToMarkdown} gives an owner whose bio is still the configured HTML
 * something to start from.
 *
 * Supported: paragraphs, line breaks (each newline is one, as Mastodon treats
 * plain text), `**bold**`, `*italic*`, `[text](url)`, bare and `<…>` web
 * addresses, `-` and `1.` lists, and backslash escapes. Everything else is
 * shown as typed.
 *
 * Safe by construction: every character of the input is either escaped or
 * consumed as one of the marks above, and the only attribute that carries input
 * is `href`, which is a parsed http(s) URL. The output is thus within the
 * allowlist of `sanitize.ts`, and HTML typed into a bio stays text.
 */

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const LIST_ITEM = /^ {0,3}(?:([-*+])|\d{1,9}[.)])[ \t]+(?=\S)/;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The serialized form of an absolute http(s) URL without credentials. */
function webUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
    ? url.href
    : null;
}

function anchor(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}" rel="nofollow noopener" target="_blank">${label}</a>`;
}

/** A piece of inline output: finished HTML, or a run of `*` or `_`. */
type Token = { html: string } | DelimiterRun;

interface DelimiterRun {
  readonly char: string;
  /** Characters of the run that no emphasis has used. */
  length: number;
  canOpen: boolean;
  canClose: boolean;
  /** Closing tags, before what is left of the run. */
  before: string;
  /** Opening tags, after what is left of the run. */
  after: string;
}

/** CommonMark's flanking rules, which decide what a run of `*` or `_` can do. */
function delimiterRun(text: string, start: number, end: number): DelimiterRun {
  const char = text[start] as string;
  const previous = text[start - 1] ?? " ";
  const next = text[end] ?? " ";
  const isSpace = (c: string) => /\s/.test(c);
  const isPunctuation = (c: string) => /[\p{P}\p{S}]/u.test(c);
  const left =
    !isSpace(next) &&
    (!isPunctuation(next) || isSpace(previous) || isPunctuation(previous));
  const right =
    !isSpace(previous) &&
    (!isPunctuation(previous) || isSpace(next) || isPunctuation(next));
  // A `_` inside a word, as in `snake_case`, is not emphasis.
  const inWord = char === "_" && left && right;
  return {
    char,
    length: end - start,
    canOpen: left && (!inWord || isPunctuation(previous)),
    canClose: right && (!inWord || isPunctuation(next)),
    before: "",
    after: "",
  };
}

/** Pair the runs up, innermost first, and join the tokens. */
function joinTokens(tokens: readonly Token[]): string {
  const runs = tokens.filter((t): t is DelimiterRun => "char" in t);
  runs.forEach((closer, index) => {
    for (let i = index - 1; i >= 0 && closer.canClose; i -= 1) {
      const opener = runs[i] as DelimiterRun;
      if (!opener.canOpen || opener.char !== closer.char) continue;
      while (opener.length > 0 && closer.length > 0) {
        const strong = opener.length > 1 && closer.length > 1;
        const tag = strong ? "strong" : "em";
        opener.after = `<${tag}>${opener.after}`;
        closer.before += `</${tag}>`;
        opener.length -= strong ? 2 : 1;
        closer.length -= strong ? 2 : 1;
      }
      // What lies between is inside this emphasis now, so it cannot pair with
      // anything outside it: tags must nest.
      for (const between of runs.slice(i + 1, index)) between.canOpen = false;
      if (opener.length === 0) opener.canOpen = false;
      if (closer.length === 0) {
        closer.canOpen = false;
        break;
      }
    }
  });
  return tokens
    .map((t) =>
      "char" in t ? t.before + t.char.repeat(t.length) + t.after : t.html,
    )
    .join("");
}

/** The end of a bare address: without the punctuation of its sentence. */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    if (last === undefined) return url;
    const opens = url.split("(").length;
    if (
      last === ")" ? url.split(")").length > opens : /[.,:;!?'"*_]/.test(last)
    )
      url = url.slice(0, -1);
    else return url;
  }
}

/** `[label](url)` at `start`, or null when it is not a usable link. */
function linkAt(
  text: string,
  start: number,
): { label: string; href: string; end: number } | null {
  let close = start + 1;
  while (close < text.length && text[close] !== "]") {
    if (text[close] === "[") return null;
    close += text[close] === "\\" ? 2 : 1;
  }
  if (text[close + 1] !== "(") return null;
  let end = close + 2;
  for (let depth = 0; end < text.length; end += 1) {
    if (/\s/.test(text[end] as string)) return null;
    if (text[end] === "(") depth += 1;
    else if (text[end] === ")" && depth-- === 0) break;
  }
  if (text[end] !== ")") return null;
  const href = webUrl(text.slice(close + 2, end));
  const label = text.slice(start + 1, close);
  if (href === null || label.trim() === "") return null;
  return { label, href, end: end + 1 };
}

function renderInline(text: string, links = true): string {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    const next = text[at + 1];
    if (char === "\\" && next !== undefined && PUNCTUATION.test(next)) {
      tokens.push({ html: escapeHtml(next) });
      at += 2;
      continue;
    }
    if (char === "\n") {
      tokens.push({ html: "<br>" });
      at += 1;
      continue;
    }
    if (char === "*" || char === "_") {
      let end = at + 1;
      while (text[end] === char) end += 1;
      tokens.push(delimiterRun(text, at, end));
      at = end;
      continue;
    }
    if (links && char === "[") {
      const link = linkAt(text, at);
      if (link) {
        const label = renderInline(link.label, false);
        tokens.push({ html: anchor(link.href, label) });
        at = link.end;
        continue;
      }
    }
    if (links && /[<h]/i.test(char)) {
      const angled = char === "<";
      const rest = text.slice(angled ? at + 1 : at, at + 2_048);
      const match = /^https?:\/\/[^\s<>]+/i.exec(rest)?.[0];
      const inWord = !angled && /[\p{L}\p{N}]/u.test(text[at - 1] ?? "");
      const url =
        match === undefined || inWord
          ? ""
          : angled && rest[match.length] === ">"
            ? match
            : angled
              ? ""
              : trimUrl(match);
      const href = webUrl(url);
      if (href !== null) {
        tokens.push({ html: anchor(href, escapeHtml(url)) });
        at += url.length + (angled ? 2 : 0);
        continue;
      }
    }
    tokens.push({ html: escapeHtml(char) });
    at += 1;
  }
  return joinTokens(tokens);
}

/** One block of lines without a blank line between them. */
function renderBlock(lines: readonly string[]): string {
  let html = "";
  let list: "ul" | "ol" | null = null;
  let text: string[] = [];
  const flush = (): void => {
    if (text.length === 0) return;
    const inline = renderInline(text.join("\n"));
    html += list ? `<li>${inline}</li>` : `<p>${inline}</p>`;
    text = [];
  };
  for (const line of lines) {
    const item = LIST_ITEM.exec(line);
    // Only `1.` starts a numbered list, so that "2024. A good year" stays text.
    const kind: "ul" | "ol" | null = !item
      ? null
      : item[1]
        ? "ul"
        : list === "ol" || /^ {0,3}1[.)]/.test(line)
          ? "ol"
          : null;
    if (item && kind) {
      flush();
      if (list !== kind) html += `${list ? `</${list}>` : ""}<${kind}>`;
      list = kind;
      text.push(line.slice(item[0].length).trimEnd());
    } else {
      text.push(line.trim());
    }
  }
  flush();
  return list ? `${html}</${list}>` : html;
}

/** Render a bio's Markdown (see the module comment) as profile HTML. */
export function markdownToHtml(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .split(/\n(?:[ \t]*\n)+/)
    .map((block) => block.split("\n").filter((line) => line.trim() !== ""))
    .filter((lines) => lines.length > 0)
    .map(renderBlock)
    .join("");
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  hellip: "…",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name) return ENTITIES[name] ?? whole;
      const code = decimal ? Number(decimal) : parseInt(hex ?? "", 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

/** Escape what {@link renderInline} would read as a mark. */
function escapeMarkdown(value: string): string {
  return value.replace(/[\\*[]|_/g, (mark, at: number) => {
    const inWord =
      mark === "_" &&
      /[\p{L}\p{N}]/u.test(value[at - 1] ?? "") &&
      /[\p{L}\p{N}]/u.test(value[at + 1] ?? "");
    return inWord ? mark : `\\${mark}`;
  });
}

/** Escape a line's own text where it would start a list. */
function escapeLineStart(line: string): string {
  return line
    .replace(/^([-+])(?=\s)/, "\\$1")
    .replace(/^1([.)])(?=\s)/, "1\\$1");
}

/** The HTML without its comments. One without an end takes the rest, as in a browser. */
function withoutComments(html: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = html.indexOf("<!--", at);
    if (start === -1) return out + html.slice(at);
    out += html.slice(at, start);
    const end = html.indexOf("-->", start + 4);
    if (end === -1) return out;
    at = end + 3;
  }
}

/**
 * The text of an HTML fragment, for a place that shows no markup. Blocks and
 * line breaks become newlines. The result is text: escape it before it goes
 * into HTML again.
 */
export function htmlToText(html: string): string {
  let out = "";
  let hidden = false;
  for (const [token] of withoutComments(html).matchAll(
    /<\/?[a-z][^<>]*>|[^<]+|</gi,
  )) {
    const tag = /^<(\/?)([a-z][a-z0-9]*)/i.exec(token);
    if (!tag) {
      if (!hidden) out += decodeEntities(token.replace(/\s+/g, " "));
      continue;
    }
    const name = tag[2]?.toLowerCase() ?? "";
    if (name === "script" || name === "style") hidden = tag[1] !== "/";
    else if (/^(?:br|p|div|li|ul|ol|blockquote|h[1-6])$/.test(name))
      out += "\n";
  }
  return out
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ ?\n[ \n]*/g, "\n")
    .trim();
}

/**
 * The Markdown of a configured HTML bio. What the subset has no mark for keeps
 * its text. For the site owner's own HTML: this is a reader's best effort, not
 * a sanitizer.
 */
export function htmlToMarkdown(html: string): string {
  const blocks: string[] = [];
  let line = "";
  let marker = "";
  let lines: string[] = [];
  const lists: { ordered: boolean; count: number }[] = [];
  let link: { href: string; start: number; text: string } | null = null;
  /** Inside a script or a style, whose text is not part of the bio. */
  let hidden = false;

  const endLine = (): void => {
    const content = line.replace(/[ \t]+/g, " ").trim();
    if (content !== "") {
      lines.push(marker + (marker ? content : escapeLineStart(content)));
      marker = "";
    }
    line = "";
  };
  const endBlock = (): void => {
    endLine();
    if (lines.length > 0) blocks.push(lines.join("\n"));
    lines = [];
  };

  // No part can cross the next `<`, so the scan is linear.
  for (const [token] of withoutComments(html).matchAll(
    /<\/?[a-z][^<>]*>|[^<]+|</gi,
  )) {
    const tag = /^<(\/?)([a-z][a-z0-9]*)/i.exec(token);
    if (!tag) {
      if (hidden) continue;
      const text = decodeEntities(token).replace(/[ \t\r\n]+/g, " ");
      if (link) link.text += text;
      line += escapeMarkdown(text);
      continue;
    }
    const closing = tag[1] === "/";
    switch (tag[2]?.toLowerCase()) {
      case "script":
      case "style":
        hidden = !closing;
        break;
      case "br":
        endLine();
        break;
      case "p":
      case "div":
        // A paragraph inside a list item does not end the list.
        if (lists.length === 0) endBlock();
        break;
      case "ul":
      case "ol":
        if (closing) {
          lists.pop();
          if (lists.length === 0) endBlock();
          else endLine();
        } else {
          if (lists.length === 0) endBlock();
          else endLine();
          lists.push({ ordered: /^<ol/i.test(token), count: 0 });
        }
        break;
      case "li": {
        endLine();
        const list = lists.at(-1);
        if (!closing && list) {
          list.count += 1;
          marker = list.ordered ? `${list.count}. ` : "- ";
        }
        break;
      }
      case "strong":
      case "b":
        line += "**";
        break;
      case "em":
      case "i":
        line += "*";
        break;
      case "a": {
        if (!closing) {
          const attribute =
            /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(token);
          const href = webUrl(
            decodeEntities(
              attribute?.[1] ?? attribute?.[2] ?? attribute?.[3] ?? "",
            ),
          );
          link = href ? { href, start: line.length, text: "" } : null;
          break;
        }
        if (!link || link.text.trim() === "") {
          link = null;
          break;
        }
        const label = line.slice(link.start);
        // A link whose text is its address is written as the address alone.
        line =
          line.slice(0, link.start) +
          (webUrl(link.text.trim()) === link.href
            ? link.text
            : `[${label}](${link.href.replace(/\(/g, "%28").replace(/\)/g, "%29")})`);
        link = null;
        break;
      }
    }
  }
  endBlock();
  return blocks.join("\n\n");
}
