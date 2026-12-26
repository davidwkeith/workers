/**
 * `@dwk/standard-site/records` — the Standard.site records of a site, their
 * addresses, and the `<link>` elements that name them.
 *
 * Pure and synchronous, with no Workers runtime and no dependency, so a static
 * site generator can use it too. A record's address is computed from the article,
 * not given by a server: a page can name its record before the record exists, and
 * a build needs no list of addresses from an earlier one.
 *
 * @see https://standard.site/docs/introduction/
 * @see spec/packages/standard-site.md
 * @packageDocumentation
 */

export const PUBLICATION_COLLECTION = "site.standard.publication";
export const DOCUMENT_COLLECTION = "site.standard.document";

/** The site, or the part of it, that the articles belong to. */
export interface Publication {
  /** The account that holds the records, e.g. `did:plc:…`. */
  readonly did: string;
  /**
   * The record key: a TID. Choose it once, for example with {@link stableRkey},
   * and keep it: a different key is a different publication, subscribers stay
   * with the old one, and every article gets a new record.
   */
  readonly rkey: string;
  /** Base address, without a trailing slash, e.g. `https://example.com`. */
  readonly url: string;
  readonly name: string;
  readonly description?: string;
  /** Whether apps can suggest the publication to readers. Unset, apps decide. */
  readonly showInDiscover?: boolean;
}

/** One **public** article. Never pass a draft, a private or an unlisted one. */
export interface StandardDocument {
  /**
   * What follows {@link Publication.url} in the article's canonical address,
   * with the leading slash, and with the trailing slash if the address has one.
   * Percent-encoded, as in the address: `/caf%C3%A9`.
   */
  readonly path: string;
  readonly title: string;
  /**
   * The time of the first publication. With `path` and {@link Publication.rkey},
   * it gives the record key.
   */
  readonly publishedAt: Date | string;
  readonly updatedAt?: Date | string;
  readonly description?: string;
  /** Without `#`. */
  readonly tags?: readonly string[];
  /** The whole article as plain text. Bluesky computes the reading time from it. */
  readonly textContent?: string;
}

/** A record as it is stored. */
export type StandardSiteRecord = { readonly $type: string } & Readonly<
  Record<string, unknown>
>;

const TID = /^[234567a-j][234567a-z]{12}$/;
const TID_CHARACTERS = "234567abcdefghijklmnopqrstuvwxyz";
/**
 * A longer text is left out, not cut: half of it would give a wrong reading time,
 * and a server refuses a record that is too large.
 */
const MAX_TEXT_BYTES = 100_000;

function fail(message: string): never {
  throw new Error(`@dwk/standard-site: ${message}`);
}

const encoder = new TextEncoder();

/** 32-bit FNV-1a. It spreads keys; it protects nothing. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of encoder.encode(text)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash;
}

function toDate(value: Date | string, name: string): Date {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? fail(`\`${name}\` is not a valid date`)
    : date;
}

/**
 * A [TID](https://atproto.com/specs/tid) that is always the same for the same
 * `date` and `seed`. The part of a TID that is random elsewhere, and the
 * microseconds that a `Date` does not have, come from `seed`.
 */
export function stableRkey(date: Date | string, seed: string): string {
  const hash = fnv1a(seed);
  const millis = Math.max(0, toDate(date, "date").getTime());
  const micros = BigInt(millis) * 1000n + BigInt((hash >>> 10) % 1000);
  let value = micros * 1024n + BigInt(hash & 0x3ff);
  let key = "";
  for (let i = 0; i < 13; i++) {
    key = TID_CHARACTERS.charAt(Number(value & 31n)) + key;
    value >>= 5n;
  }
  return key;
}

/** Throw if the publication cannot work. */
export function checkPublication(publication: Publication): void {
  const { did, rkey, url, name } = publication;
  if (!/^did:(plc|web):[A-Za-z0-9._:%-]+$/.test(did)) {
    fail("`publication.did` is not a DID");
  }
  if (!TID.test(rkey)) fail("`publication.rkey` is not a TID");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail("`publication.url` is not a valid URL");
  }
  if (
    parsed.protocol !== "https:" ||
    url !== `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}` ||
    url.endsWith("/")
  ) {
    fail(
      "`publication.url` must be an https address without a trailing slash, query or fragment",
    );
  }
  if (name.trim() === "") fail("`publication.name` is empty");
}

/** `at://` address of the publication record. */
export function publicationUri(publication: Publication): string {
  return `at://${publication.did}/${PUBLICATION_COLLECTION}/${publication.rkey}`;
}

/**
 * Record key of an article. A new `path` or `publishedAt` gives a new record. The
 * publication is part of it, because one account can have the articles of two
 * sites, and those can have the same path and date.
 */
export function documentRkey(
  publication: Pick<Publication, "rkey">,
  document: Pick<StandardDocument, "path" | "publishedAt">,
): string {
  return stableRkey(
    document.publishedAt,
    `${publication.rkey}\n${document.path}`,
  );
}

/** `at://` address of an article's record. */
export function documentUri(
  publication: Publication,
  document: Pick<StandardDocument, "path" | "publishedAt">,
): string {
  return `at://${publication.did}/${DOCUMENT_COLLECTION}/${documentRkey(publication, document)}`;
}

/**
 * Path that must answer with {@link publicationUri} on the publication's host.
 * @see https://standard.site/docs/verification/
 */
export function verificationPath(publication: Publication): string {
  const { pathname } = new URL(publication.url);
  return `/.well-known/${PUBLICATION_COLLECTION}${pathname.replace(/\/$/, "")}`;
}

/** A `<link>` for the `<head>` of a page. */
export interface StandardSiteLink {
  readonly rel: string;
  readonly href: string;
}

/**
 * The links of a page: of an article when `document` is there, else of the home
 * page. They must be in the HTML that the server sends. Bluesky's crawler runs no
 * scripts.
 */
export function standardSiteLinks(
  publication: Publication,
  document?: Pick<StandardDocument, "path" | "publishedAt">,
): readonly StandardSiteLink[] {
  return [
    ...(document
      ? [
          {
            rel: DOCUMENT_COLLECTION,
            href: documentUri(publication, document),
          },
        ]
      : []),
    { rel: PUBLICATION_COLLECTION, href: publicationUri(publication) },
  ];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cut `value` to the two limits that a lexicon gives, with an ellipsis. */
function limit(value: string, maxGraphemes: number, maxBytes: number): string {
  const text = value.trim();
  // A text has at most as many graphemes as bytes, so most need no count.
  const bytes = encoder.encode(text).length;
  if (bytes <= maxGraphemes) return text;
  let result = "";
  let used = 0;
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    const size = encoder.encode(segment).length;
    // Keep room for the ellipsis: one grapheme, three bytes.
    if (count === maxGraphemes - 1 || used + size > maxBytes - 3) {
      return result.length + segment.length === text.length &&
        used + size <= maxBytes
        ? text
        : `${result.trimEnd()}…`;
    }
    result += segment;
    used += size;
    count++;
  }
  return text;
}

/** The `site.standard.publication` record, without its icon. */
export function publicationRecord(
  publication: Publication,
): StandardSiteRecord {
  const { url, name, description, showInDiscover } = publication;
  return {
    $type: PUBLICATION_COLLECTION,
    url,
    name: limit(name, 500, 5000),
    ...(description?.trim()
      ? { description: limit(description, 3000, 30_000) }
      : {}),
    ...(showInDiscover !== undefined
      ? { preferences: { showInDiscover } }
      : {}),
  };
}

/** The `site.standard.document` record of an article. */
export function documentRecord(
  publication: Publication,
  document: StandardDocument,
): StandardSiteRecord {
  const { path, title, description, tags, textContent } = document;
  if (!path.startsWith("/")) fail("a document's `path` must start with `/`");
  if (title.trim() === "") fail("a document needs a `title`");
  const published = toDate(document.publishedAt, "publishedAt");
  const updated =
    document.updatedAt === undefined
      ? published
      : toDate(document.updatedAt, "updatedAt");
  const labels = [
    ...new Set(
      (tags ?? []).map((tag) =>
        limit(tag.trim().replace(/^#+/, ""), 128, 1280),
      ),
    ),
  ].filter((tag) => tag !== "");
  const text = textContent?.trim() ?? "";
  return {
    $type: DOCUMENT_COLLECTION,
    site: publicationUri(publication),
    path,
    title: limit(title, 500, 5000),
    publishedAt: published.toISOString(),
    ...(updated > published ? { updatedAt: updated.toISOString() } : {}),
    ...(description?.trim()
      ? { description: limit(description, 3000, 30_000) }
      : {}),
    ...(labels.length > 0 ? { tags: labels } : {}),
    ...(text !== "" && encoder.encode(text).length <= MAX_TEXT_BYTES
      ? { textContent: text }
      : {}),
  };
}
