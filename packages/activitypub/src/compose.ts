/**
 * Turn the plain text that a Mastodon app sends into the HTML of an AS2 `Note`,
 * and find the accounts and hashtags it names. Mastodon apps submit plain text
 * and expect the server to do this.
 *
 * Pure: the caller resolves the handles ({@link mentionedHandles}) to actors.
 */

/** An account that a handle in the text stands for. */
export interface Mention {
  /** The actor IRI: who the post is addressed to. */
  readonly actor: string;
  /** Where a reader of the post goes: the profile page, or the actor IRI. */
  readonly url: string;
}

/** Resolved mentions, keyed by the handle as {@link mentionedHandles} gives it. */
export type Mentions = ReadonlyMap<string, Mention>;

/**
 * A web address, `@user@host`, or `#tag`. The address comes first, so that an
 * `@` or `#` inside one is never read as a mention or a hashtag.
 */
const TOKEN =
  /(?<url>https?:\/\/[^\s<>"]+)|(?<![\p{L}\p{N}_/=@])@(?<user>[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)@(?<host>[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)|(?<![\p{L}\p{N}_/&#])#(?<tag>[\p{N}_]*[\p{L}_][\p{L}\p{N}_]*)/giu;

/** Escape the HTML metacharacters, also for a quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The handles in `text`, as `user@host` in lower case, each one once. */
export function mentionedHandles(text: string): string[] {
  const handles = [...text.matchAll(TOKEN)].flatMap(({ groups }) =>
    groups?.user ? [`${groups.user}@${groups.host}`.toLowerCase()] : [],
  );
  return [...new Set(handles)];
}

/** The hashtags in `text`, without `#`, each one once. */
export function hashtags(text: string): string[] {
  const tags = new Map<string, string>();
  for (const { groups } of text.matchAll(TOKEN)) {
    const tag = groups?.tag;
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()];
}

/**
 * The end of a web address in running text: without the punctuation that
 * belongs to the sentence. A `)` stays when the address has its `(`.
 */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1) ?? "";
    const unmatched =
      last === ")" && url.split("(").length < url.split(")").length;
    if (!unmatched && !/[.,;:!?'*\]}]/.test(last)) return url;
    url = url.slice(0, -1);
  }
}

function lineToHtml(line: string, mentions: Mentions): string {
  let html = "";
  let end = 0;
  for (const match of line.matchAll(TOKEN)) {
    const { url, user, host } = match.groups ?? {};
    let text = match[0];
    let link: string | undefined;
    if (url) {
      text = trimUrl(url);
      if (URL.canParse(text)) {
        const address = escapeHtml(text);
        link = `<a href="${address}" rel="nofollow noopener">${address}</a>`;
      }
    } else if (user) {
      const mention = mentions.get(`${user}@${host}`.toLowerCase());
      // The markup that Mastodon sends, which other servers look for.
      link =
        mention &&
        `<span class="h-card"><a href="${escapeHtml(mention.url)}" class="u-url mention">@<span>${escapeHtml(user)}</span></a></span>`;
    }
    if (!link) continue;
    html += escapeHtml(line.slice(end, match.index)) + link;
    end = match.index + text.length;
  }
  return html + escapeHtml(line.slice(end));
}

/**
 * The HTML for `text`: a blank line splits paragraphs, a single line break is a
 * `<br>`, and web addresses and resolved mentions are links. A hashtag stays
 * text, because this site has no page for it to link to.
 */
export function textToHtml(text: string, mentions: Mentions): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => {
      const lines = paragraph
        .split("\n")
        .map((line) => lineToHtml(line, mentions));
      return `<p>${lines.join("<br>")}</p>`;
    })
    .join("");
}

/**
 * The HTML of a post that quotes the one at `url`, if any, with a link for a server or
 * an app that knows no quotes. The others hide the class, as in Mastodon.
 */
export function withQuoteLink(html: string, url: string | undefined): string {
  if (url === undefined) return html;
  const address = escapeHtml(url);
  return html.includes(`href="${address}"`)
    ? html
    : `<p class="quote-inline">RE: <a href="${address}" rel="nofollow noopener">${address}</a></p>${html}`;
}

/** The address in the link that {@link withQuoteLink} made. */
export function quoteLink(html: unknown): string | undefined {
  const [, address] =
    /^<p class="quote-inline">RE: <a href="([^"]*)"/.exec(String(html)) ?? [];
  return address?.replace(/&amp;/g, "&");
}

/** The handle that a link to an account stands for, from the `Mention` tags. */
function handleOf(user: string, href: string, tag: unknown): string {
  const names = (Array.isArray(tag) ? tag : [tag]).flatMap((item: unknown) => {
    const { type, name } = (item ?? {}) as Record<string, unknown>;
    return type === "Mention" &&
      typeof name === "string" &&
      name.toLowerCase().startsWith(`@${user.toLowerCase()}@`)
      ? [name]
      : [];
  });
  // Two accounts can have the same name on different servers.
  const host = URL.canParse(href) ? new URL(href).host : "";
  return (
    names.find((name) => name.endsWith(`@${host}`)) ?? names[0] ?? `@${user}`
  );
}

/** The parts of the HTML that {@link textToHtml} makes. */
const HTML_PART =
  /<a href="(?<href>[^"]*)" class="u-url mention">@<span>(?<user>[^<]*)<\/span><\/a>|(?<end><\/p>\s*<p>)|(?<br><br\s*\/?>)|<[^>]*>|(?<text>[^<]+|<)/gi;

const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
};

/**
 * The text that {@link textToHtml} made `html` from, as far as the HTML and the
 * `tag` of the post still say it. The result is text, for an edit box: it can
 * have a `<`, so it MUST NOT be used as HTML.
 */
export function htmlToText(html: string, tag?: unknown): string {
  return [...html.matchAll(HTML_PART)]
    .map(({ groups: { href, user, end, br, text } = {} }) => {
      if (user !== undefined) return handleOf(user, href ?? "", tag);
      if (end) return "\n\n";
      if (br) return "\n";
      return (text ?? "").replace(
        /&(?:amp|lt|gt|quot);/g,
        (entity) => ENTITIES[entity] ?? entity,
      );
    })
    .join("");
}
