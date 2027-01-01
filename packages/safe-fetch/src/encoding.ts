/**
 * `@dwk/safe-fetch` — the text of a body from another site.
 *
 * Not every site writes UTF-8, and an older page that is read as UTF-8 loses
 * its quotes and accents. This goes by what the sender says, in the order of
 * the HTML standard (https://html.spec.whatwg.org/multipage/parsing.html#determining-the-character-encoding):
 * the byte order mark, the `Content-Type` header, the name in the document
 * itself, and last a default. XML has the same order (RFC 7303 §3).
 *
 * @packageDocumentation
 */

/**
 * How much of a document is searched for the name of its encoding. A browser
 * looks at the first 1024 bytes, and starts again when it finds the name later.
 */
const MAX_SCAN_BYTES = 64 * 1024;

/** The elements with only text up to their end tag. */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "title",
  "textarea",
  "noscript",
  "noframes",
  "noembed",
  "iframe",
  "xmp",
]);

/**
 * Decode `bytes` as the text that `contentType` and the document say it is.
 * JSON and URL-encoded forms are always UTF-8, and so is everything that names
 * no encoding, except HTML: if that is not correct UTF-8, it is windows-1252.
 * Never throws: a label that the runtime's `TextDecoder` does not have counts
 * as no label.
 */
export function decodeText(
  bytes: Uint8Array,
  contentType: string | null,
): string {
  return new TextDecoder(encodingOf(bytes, contentType)).decode(bytes);
}

function encodingOf(bytes: Uint8Array, contentType: string | null): string {
  const marked = markedEncoding(bytes);
  if (marked !== undefined) return marked;

  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (/[/+]json$/.test(type) || type === "application/x-www-form-urlencoded") {
    return "utf-8";
  }

  const stated = supported(
    contentType?.match(/;\s*charset\s*=\s*"?([^";,\s]+)/i)?.[1],
  );
  if (stated !== undefined) return stated;

  // One character for each byte. The names are ASCII in every encoding that
  // can have them here.
  const start = new TextDecoder("windows-1252").decode(
    bytes.subarray(0, MAX_SCAN_BYTES),
  );
  if (type !== "text/html" && type !== "application/xhtml+xml") {
    return declaredEncoding(start) ?? "utf-8";
  }
  return (
    metaEncoding(start) ??
    declaredEncoding(start) ??
    (isUtf8(bytes) ? "utf-8" : "windows-1252")
  );
}

/** The encoding that a byte order mark names. */
function markedEncoding(bytes: Uint8Array): string | undefined {
  const [first, second, third] = bytes;
  if (first === 0xef && second === 0xbb && third === 0xbf) return "utf-8";
  if (first === 0xfe && second === 0xff) return "utf-16be";
  if (first === 0xff && second === 0xfe) return "utf-16le";
  return undefined;
}

/** The encoding in the XML declaration. An old HTML page can have one too. */
function declaredEncoding(document: string): string | undefined {
  const declaration = document.startsWith("<?xml")
    ? document.slice(0, document.indexOf(">") + 1)
    : "";
  return asciiEncoding(
    declaration.match(/\sencoding\s*=\s*["']([^"']+)["']/)?.[1],
  );
}

/**
 * The encoding that a `<meta>` element in the head of an HTML page names.
 * A tag in a script or in other text is not an element.
 */
function metaEncoding(page: string): string | undefined {
  const lowercase = page.toLowerCase();
  let position = page.indexOf("<");
  while (position >= 0) {
    // Long enough for every start that this looks for.
    const start = lowercase.slice(position, position + 7);
    let end: number;
    if (start.startsWith("<!--")) {
      // The two hyphens of the start can also be the ones of the end: `<!-->`.
      end = page.indexOf("-->", position + 2);
    } else if (
      position >= 1024 &&
      (start.startsWith("<body") || start.startsWith("</head"))
    ) {
      return undefined;
    } else if (/^<\/?[a-z]/.test(start)) {
      const tag = readTag(page, position + 1);
      if (/^<meta[\t\n\f\r /]/.test(start)) {
        const encoding = namedEncoding(tag.attributes);
        if (encoding !== undefined) return encoding;
      }
      end = TEXT_ELEMENTS.has(tag.name)
        ? lowercase.indexOf(`</${tag.name}`, tag.end)
        : tag.end;
    } else {
      end = /^<[!/?]/.test(start) ? page.indexOf(">", position) : position;
    }
    if (end < 0) return undefined;
    position = page.indexOf("<", end + 1);
  }
  return undefined;
}

/** The encoding that the attributes of a `<meta>` element name. */
function namedEncoding(
  attributes: ReadonlyMap<string, string>,
): string | undefined {
  const charset = attributes.get("charset");
  if (charset !== undefined) return asciiEncoding(charset);
  if (attributes.get("http-equiv")?.toLowerCase() !== "content-type") {
    return undefined;
  }
  return asciiEncoding(
    attributes.get("content")?.match(/charset\s*=\s*["']?([^"';\s]+)/i)?.[1],
  );
}

const SPACE = /[\t\n\f\r ]/;
const SPACE_OR_SLASH = /[\t\n\f\r /]/;

/**
 * The tag whose name starts at `start`: the name, the attributes, and the
 * position of the `>` at its end. A `>` in a quoted value is not the end. Each
 * character is read once, also when the tag never ends.
 */
function readTag(
  page: string,
  start: number,
): { name: string; attributes: Map<string, string>; end: number } {
  const attributes = new Map<string, string>();
  let position = start;
  /** Moves on while the character passes `test`, and returns those characters. */
  const take = (test: (character: string) => boolean): string => {
    const from = position;
    while (position < page.length && test(page.charAt(position))) position += 1;
    return page.slice(from, position);
  };
  const tagName = take(
    (character) => !SPACE_OR_SLASH.test(character) && character !== ">",
  ).toLowerCase();
  for (;;) {
    take((character) => SPACE_OR_SLASH.test(character));
    if (position >= page.length || page.charAt(position) === ">") {
      return { name: tagName, attributes, end: position };
    }
    const first = position;
    const name = take(
      (character) =>
        !SPACE_OR_SLASH.test(character) &&
        character !== ">" &&
        (character !== "=" || position === first),
    ).toLowerCase();
    take((character) => SPACE.test(character));
    let value = "";
    if (page.charAt(position) === "=") {
      position += 1;
      take((character) => SPACE.test(character));
      const quote = page.charAt(position);
      if (quote === '"' || quote === "'") {
        position += 1;
        value = take((character) => character !== quote);
        // The page ended inside the value, so this is not an attribute.
        if (position >= page.length) {
          return { name: tagName, attributes, end: position };
        }
        position += 1;
      } else {
        value = take(
          (character) => !SPACE.test(character) && character !== ">",
        );
      }
    }
    if (!attributes.has(name)) attributes.set(name, value);
  }
}

/**
 * The encoding for a label in a document that was readable as ASCII, so the
 * document cannot be UTF-16.
 */
function asciiEncoding(label: string | undefined): string | undefined {
  if (label?.trim().toLowerCase() === "x-user-defined") return "windows-1252";
  const encoding = supported(label);
  return encoding?.startsWith("utf-16") ? "utf-8" : encoding;
}

/** The encoding that a label means, or `undefined` when there is no such label. */
function supported(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
}

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}
