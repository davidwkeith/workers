/**
 * Conversion between the JSON records clients send over XRPC and the DAG-CBOR
 * blocks stored in the repository. AT Protocol records travel as JSON on the
 * wire but are content-addressed as DAG-CBOR, so the two link/byte types that
 * JSON cannot represent natively use the IPLD DAG-JSON conventions:
 * `{"$link": "<cid>"}` for a CID and `{"$bytes": "<base64>"}` for bytes.
 *
 * JSON to DAG-CBOR also checks the record against the data model
 * (https://atproto.com/specs/data-model), because other servers refuse a record
 * that breaks it. DAG-CBOR to JSON does not: it reads what is already stored.
 *
 * Pure and runtime-free.
 */

import { assignKey, type CborValue } from "./cbor.js";
import { CID, DAG_CBOR_CODEC, RAW_CODEC } from "./cid.js";
import { invalidRequest, type XrpcError } from "./xrpc.js";

/** Any JSON value (records are JSON on the wire). */
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64Decode(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Bytes in a CIDv1 with a one-byte codec and a 32-byte SHA-256 digest. */
const CID_BYTES = 36;

/**
 * Levels of objects and arrays in a record. The data validation guide calls 32
 * reasonable (https://atproto.com/guides/data-validation), but a record above it
 * is still correct. This higher limit only keeps the recursion off the stack limit.
 */
const MAX_DEPTH = 128;

/** A 400 that names the field at fault, e.g. `record.embed.size`. */
function invalidField(path: string, reason: string): XrpcError {
  return invalidRequest(`${path}: ${reason}`);
}

/** The value of a `$link` / `$bytes` object, which has that one string field. */
function onlyField(
  value: { [key: string]: JsonValue },
  key: "$link" | "$bytes",
  path: string,
): string {
  if (Object.keys(value).length !== 1) {
    throw invalidField(path, `\`${key}\` must be the only field`);
  }
  const text = value[key];
  if (typeof text !== "string") {
    throw invalidField(path, `\`${key}\` must be a string`);
  }
  return text;
}

function parseLink(text: string, path: string): CID {
  let cid: CID;
  try {
    cid = CID.parse(text);
  } catch {
    throw invalidField(path, "`$link` must be a CIDv1 in base32");
  }
  // The header is checked byte by byte: `CID.parse` also reads a header value
  // that is written in more bytes than it needs, and a digest of another length.
  const [version, codec, hash, hashLength] = cid.bytes;
  if (
    cid.bytes.length !== CID_BYTES ||
    version !== 0x01 ||
    (codec !== DAG_CBOR_CODEC && codec !== RAW_CODEC) ||
    hash !== 0x12 ||
    hashLength !== 0x20
  ) {
    throw invalidField(
      path,
      "`$link` must use the `dag-cbor` or `raw` codec and SHA-256",
    );
  }
  return cid;
}

function parseBytes(text: string, path: string): Uint8Array {
  try {
    return base64Decode(text);
  } catch {
    throw invalidField(path, "`$bytes` must be base64");
  }
}

/** Check the fields that a converted `$type: "blob"` object must have. */
function assertBlob(blob: { [key: string]: CborValue }, path: string): void {
  if (!(blob.ref instanceof CID) || blob.ref.codec !== RAW_CODEC) {
    throw invalidField(path, "blob `ref` must be a link with the `raw` codec");
  }
  if (typeof blob.mimeType !== "string" || blob.mimeType === "") {
    throw invalidField(path, "blob `mimeType` must be a non-empty string");
  }
  if (typeof blob.size !== "number" || blob.size < 0) {
    throw invalidField(path, "blob `size` must be a non-negative integer");
  }
}

function convert(value: JsonValue, path: string, depth: number): CborValue {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw invalidField(path, "floats are not allowed");
    }
    if (!Number.isSafeInteger(value)) {
      throw invalidField(path, "an integer must fit in 53 bits");
    }
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) {
    throw invalidField("record", `more than ${MAX_DEPTH} nested levels`);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      convert(item, `${path}[${index}]`, depth + 1),
    );
  }
  if (Object.hasOwn(value, "$link")) {
    return parseLink(onlyField(value, "$link", path), path);
  }
  if (Object.hasOwn(value, "$bytes")) {
    return parseBytes(onlyField(value, "$bytes", path), path);
  }
  const typed = Object.hasOwn(value, "$type");
  if (typed && (typeof value.$type !== "string" || value.$type === "")) {
    throw invalidField(path, "`$type` must be a non-empty string");
  }
  // Incoming records are untrusted: guard the `__proto__` key so it becomes an
  // own property rather than poisoning the prototype chain.
  const out: { [key: string]: CborValue } = {};
  for (const key of Object.keys(value)) {
    assignKey(
      out,
      key,
      convert(value[key] as JsonValue, `${path}.${key}`, depth + 1),
    );
  }
  if (typed && value.$type === "blob") assertBlob(out, path);
  return out;
}

/**
 * Convert incoming JSON into the DAG-CBOR value model. Throws an
 * {@link XrpcError} (400) for a value that the data model does not allow.
 */
export function jsonToCbor(value: JsonValue): CborValue {
  return convert(value, "record", 1);
}

/**
 * Convert an incoming record for `collection`. A record is an object whose
 * `$type` is its collection: a missing `$type` is added, as the reference PDS
 * does, and any other value is refused.
 */
export function recordToCbor(collection: string, record: JsonValue): CborValue {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw invalidField("record", "must be an object");
  }
  if (!Object.hasOwn(record, "$type")) {
    return jsonToCbor({ ...record, $type: collection });
  }
  const value = jsonToCbor(record);
  if (record.$type !== collection) {
    throw invalidField("record", `\`$type\` must be \`${collection}\``);
  }
  return value;
}

/** Convert a stored DAG-CBOR value back into JSON for an XRPC response. */
export function cborToJson(value: CborValue): JsonValue {
  if (value instanceof CID) return { $link: value.toString() };
  if (value instanceof Uint8Array) return { $bytes: base64Encode(value) };
  if (Array.isArray(value)) return value.map(cborToJson);
  if (value !== null && typeof value === "object") {
    // A stored record could carry a `__proto__` key; guard it so it becomes an
    // own property rather than poisoning the prototype chain.
    const out: { [key: string]: JsonValue } = {};
    for (const [key, v] of Object.entries(value))
      assignKey(out, key, cborToJson(v));
    return out;
  }
  return value;
}

/**
 * Collect the CIDs of every blob a record references. A blob is the IPLD object
 * `{ $type: "blob", ref: <CID>, mimeType, size }`; this walks the record's
 * DAG-CBOR value and returns each `ref` CID as a string. Used to tell which blobs
 * a repository still needs (e.g. after a migration import).
 */
export function extractBlobCids(value: CborValue): string[] {
  const out: string[] = [];
  const visit = (v: CborValue): void => {
    if (v instanceof CID || v instanceof Uint8Array) return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (v !== null && typeof v === "object") {
      const obj = v as { [k: string]: CborValue };
      if (obj["$type"] === "blob" && obj["ref"] instanceof CID) {
        out.push(obj["ref"].toString());
      }
      for (const key of Object.keys(obj)) visit(obj[key] as CborValue);
    }
  };
  visit(value);
  return out;
}

/** The repository path (`collection/rkey`) used as an MST key. */
export function recordPath(collection: string, rkey: string): string {
  return `${collection}/${rkey}`;
}

/** Build an `at://` record URI. */
export function atUri(did: string, collection: string, rkey: string): string {
  return `at://${did}/${collection}/${rkey}`;
}
