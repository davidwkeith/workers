/**
 * Multibase / Multikey encoding primitives used by Verifiable Credential proofs
 * and DID documents.
 *
 * Data Integrity proof values are **multibase base58-btc** strings (a leading
 * `z`), and a `Multikey` verification method publishes its public key as a
 * multibase base58-btc string over a **multicodec**-prefixed raw key. Status
 * lists are **multibase base64url** (a leading `u`). These helpers are pure
 * byte/string transforms with no Web Crypto or runtime dependency, so they
 * unit-test in isolation.
 *
 * @see https://www.w3.org/TR/controller-document/#multikey
 * @see https://github.com/multiformats/multibase
 */

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Reverse lookup: code point → value, built once.
const BASE58_LOOKUP: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    map[BASE58_ALPHABET[i]!] = i;
  }
  return map;
})();

/** Multibase prefix characters this module understands. */
export const MULTIBASE_BASE58BTC = "z";
export const MULTIBASE_BASE64URL = "u";

/**
 * Multicodec varint prefixes for the key types published as a `Multikey`.
 * Encoded as unsigned LEB128 varints (the on-disk multicodec form).
 */
export const MULTICODEC_ED25519_PUB = Uint8Array.of(0xed, 0x01);
const MULTICODEC_P256_PUB = Uint8Array.of(0x80, 0x24);
const MULTICODEC_P384_PUB = Uint8Array.of(0x81, 0x24);

/** Encode raw bytes as base58-btc (no multibase prefix). */
export function base58btcEncode(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";

  // Count and preserve leading zero bytes as leading '1's.
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;

  // Convert the base-256 big-endian integer to base-58 via repeated division.
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }

  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]!];
  }
  return out;
}

/**
 * The longest base58 value to decode: more than any key or signature here has.
 * The time to decode one grows with the square of its length.
 */
const MAX_BASE58_LENGTH = 1024;

/** Decode a base58-btc string (no multibase prefix) to raw bytes. */
export function base58btcDecode(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  if (input.length > MAX_BASE58_LENGTH) {
    throw new Error("@dwk/vc: base58 value is too long");
  }

  let zeros = 0;
  while (zeros < input.length && input[zeros] === "1") zeros++;

  const bytes: number[] = [];
  for (let i = zeros; i < input.length; i++) {
    const value = BASE58_LOOKUP[input[i]!];
    if (value === undefined) {
      throw new Error(`@dwk/vc: invalid base58 character "${input[i]}"`);
    }
    let carry = value;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + bytes.length - 1 - i] = bytes[i]!;
  }
  return out;
}

/** Base64url-encode bytes without padding. */
export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Decode a base64url string (padded or not) to bytes. */
export function base64urlDecode(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    b64.length % 4 === 0 ? b64 : b64 + "=".repeat(4 - (b64.length % 4));
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encode bytes as a multibase base58-btc string (`z…`). */
export function encodeMultibaseBase58btc(bytes: Uint8Array): string {
  return MULTIBASE_BASE58BTC + base58btcEncode(bytes);
}

/** Encode bytes as a multibase base64url string (`u…`). */
export function encodeMultibaseBase64url(bytes: Uint8Array): string {
  return MULTIBASE_BASE64URL + base64urlEncode(bytes);
}

/**
 * Decode a multibase string, dispatching on its prefix. Supports base58-btc
 * (`z`) and base64url (`u`) — the two encodings the VC suite emits.
 */
export function decodeMultibase(input: string): Uint8Array {
  if (input.length === 0) {
    throw new Error("@dwk/vc: empty multibase value");
  }
  const prefix = input[0];
  const rest = input.slice(1);
  if (prefix === MULTIBASE_BASE58BTC) return base58btcDecode(rest);
  if (prefix === MULTIBASE_BASE64URL) return base64urlDecode(rest);
  throw new Error(`@dwk/vc: unsupported multibase prefix "${prefix ?? ""}"`);
}

/**
 * Encode a raw Ed25519 public key (32 bytes) as a `Multikey`
 * `publicKeyMultibase` value: multibase base58-btc over the
 * multicodec-prefixed key.
 */
export function encodeEd25519Multikey(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.length !== 32) {
    throw new Error(
      `@dwk/vc: Ed25519 public key must be 32 bytes, got ${rawPublicKey.length}`,
    );
  }
  const prefixed = new Uint8Array(
    MULTICODEC_ED25519_PUB.length + rawPublicKey.length,
  );
  prefixed.set(MULTICODEC_ED25519_PUB, 0);
  prefixed.set(rawPublicKey, MULTICODEC_ED25519_PUB.length);
  return encodeMultibaseBase58btc(prefixed);
}

/** The raw key bytes and key type recovered from a `publicKeyMultibase`. */
export interface DecodedMultikey {
  readonly keyType: "Ed25519" | "P-256" | "P-384";
  /**
   * The key as Web Crypto's `raw` import takes it: 32 bytes for Ed25519, the
   * uncompressed point (`0x04 ‖ x ‖ y`) for P-256 and P-384.
   */
  readonly rawPublicKey: Uint8Array;
}

/** `y² = x³ - 3x + b (mod p)`; both primes are 3 mod 4. */
interface Curve {
  readonly p: bigint;
  readonly b: bigint;
}

const P256: Curve = {
  p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
  b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
};
const P384: Curve = {
  p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn,
  b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
};

function powMod(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = base % modulus;
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
  }
  return result;
}

/**
 * Expand a compressed SEC1 point (`0x02`/`0x03 ‖ x`), the only EC form a
 * Multikey holds, to `0x04 ‖ x ‖ y`. Not every runtime imports a compressed
 * point. The key is public, so the arithmetic need not be constant-time.
 */
function decompressPoint(point: Uint8Array, { p, b }: Curve): Uint8Array {
  const sign = point[0];
  if (sign !== 0x02 && sign !== 0x03) {
    throw new Error("@dwk/vc: malformed Multikey: not a compressed EC point");
  }
  const size = point.length - 1;
  let x = 0n;
  for (const byte of point.subarray(1)) x = (x << 8n) | BigInt(byte);
  if (x >= p) {
    throw new Error(
      "@dwk/vc: malformed Multikey: EC point is not on its curve",
    );
  }
  const square = ((((x * x - 3n) * x + b) % p) + p) % p;
  let y = powMod(square, (p + 1n) >> 2n, p);
  if ((y * y) % p !== square) {
    throw new Error(
      "@dwk/vc: malformed Multikey: EC point is not on its curve",
    );
  }
  if ((y & 1n) !== BigInt(sign & 1)) y = p - y;
  const out = new Uint8Array(1 + 2 * size);
  out[0] = 0x04;
  out.set(point.subarray(1), 1);
  for (let i = out.length - 1; i > size; i--) {
    out[i] = Number(y & 0xffn);
    y >>= 8n;
  }
  return out;
}

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return prefix.every((byte, i) => bytes[i] === byte);
}

/**
 * Decode a `Multikey` `publicKeyMultibase` value into its raw key bytes,
 * validating the multicodec prefix and the length: Ed25519, P-256 or P-384.
 */
export function decodeMultikey(publicKeyMultibase: string): DecodedMultikey {
  const bytes = decodeMultibase(publicKeyMultibase);
  const key = bytes.slice(2);
  if (hasPrefix(bytes, MULTICODEC_ED25519_PUB) && key.length === 32) {
    return { keyType: "Ed25519", rawPublicKey: key };
  }
  if (hasPrefix(bytes, MULTICODEC_P256_PUB) && key.length === 33) {
    return { keyType: "P-256", rawPublicKey: decompressPoint(key, P256) };
  }
  if (hasPrefix(bytes, MULTICODEC_P384_PUB) && key.length === 49) {
    return { keyType: "P-384", rawPublicKey: decompressPoint(key, P384) };
  }
  throw new Error("@dwk/vc: unsupported or malformed Multikey prefix");
}
