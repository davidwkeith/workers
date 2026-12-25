/**
 * base64url + UTF-8 helpers for the OAuth bearer-token decode path, and the
 * percent-encoding of names in storage paths.
 *
 * Dependency-free and runtime-agnostic (`atob` / `btoa` / Web `TextDecoder`
 * only) so the surrounding modules unit-test without a Workers runtime.
 */

/** Decode unpadded (or padded) base64url to bytes. */
export function base64urlToBytes(segment: string): Uint8Array {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    b64.length % 4 === 0 ? b64 : b64 + "=".repeat(4 - (b64.length % 4));
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Decode unpadded base64url to a UTF-8 string. */
export function base64urlToText(segment: string): string {
  return new TextDecoder().decode(base64urlToBytes(segment));
}

/**
 * The name that a path segment stands for, or `null` when it stands for none:
 * its percent-encoding is malformed, or it encodes a slash, which a name cannot
 * hold (draft §4).
 */
export function decodeName(segment: string): string | null {
  try {
    const name = decodeURIComponent(segment);
    return name.includes("/") ? null : name;
  } catch {
    return null;
  }
}

/** The one form of a name in a path, which is also what remotestorage.js sends. */
function encodeName(name: string): string {
  return encodeURIComponent(name).replaceAll("'", "%27");
}

/**
 * Give a storage path its one percent-encoded form, so that two spellings of a
 * name (`d'eau` and `d%27eau`) are the same document. `null` when a segment
 * stands for no name.
 */
export function canonicalPath(path: string): string | null {
  const names = path.split("/").map(decodeName);
  return names.includes(null)
    ? null
    : names.map((name) => encodeName(name ?? "")).join("/");
}

/**
 * The canonical path for a key that an earlier version stored. That version took
 * a path as it came, so a segment that stands for no name was listed as it is,
 * and that text is now its name.
 */
export function canonicalKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeName(decodeName(segment) ?? segment))
    .join("/");
}
