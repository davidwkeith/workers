import { describe, expect, it } from "vitest";

import {
  base58btcDecode,
  base58btcEncode,
  base64urlDecode,
  base64urlEncode,
  decodeMultibase,
  decodeMultikey,
  encodeEd25519Multikey,
  encodeMultibaseBase58btc,
  encodeMultibaseBase64url,
} from "./multibase.js";

describe("base58btc", () => {
  it("round-trips arbitrary bytes", () => {
    for (let i = 0; i < 50; i++) {
      const bytes = crypto.getRandomValues(new Uint8Array(i));
      expect([...base58btcDecode(base58btcEncode(bytes))]).toEqual([...bytes]);
    }
  });

  it("matches known Bitcoin base58 vectors", () => {
    // "Hello World!" → base58
    const hello = new TextEncoder().encode("Hello World!");
    expect(base58btcEncode(hello)).toBe("2NEpo7TZRRrLZSi2U");
  });

  it("preserves leading zero bytes as leading '1's", () => {
    const bytes = Uint8Array.of(0, 0, 1, 2, 3);
    const encoded = base58btcEncode(bytes);
    expect(encoded.startsWith("11")).toBe(true);
    expect([...base58btcDecode(encoded)]).toEqual([...bytes]);
  });

  it("rejects an out-of-alphabet character", () => {
    expect(() => base58btcDecode("0OIl")).toThrow(/invalid base58/);
  });
});

describe("base64url", () => {
  it("round-trips bytes without padding", () => {
    const bytes = Uint8Array.of(1, 2, 3, 4, 5);
    const encoded = base64urlEncode(bytes);
    expect(encoded).not.toContain("=");
    expect([...base64urlDecode(encoded)]).toEqual([...bytes]);
  });
});

describe("multibase dispatch", () => {
  it("encodes and decodes base58-btc (z) and base64url (u)", () => {
    const bytes = Uint8Array.of(9, 8, 7, 6);
    const z = encodeMultibaseBase58btc(bytes);
    const u = encodeMultibaseBase64url(bytes);
    expect(z[0]).toBe("z");
    expect(u[0]).toBe("u");
    expect([...decodeMultibase(z)]).toEqual([...bytes]);
    expect([...decodeMultibase(u)]).toEqual([...bytes]);
  });

  it("rejects an unknown multibase prefix", () => {
    expect(() => decodeMultibase("x123")).toThrow(/unsupported multibase/);
  });
});

describe("Ed25519 Multikey", () => {
  it("round-trips a raw key with the multicodec prefix", () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const multibase = encodeEd25519Multikey(raw);
    // Multikey for Ed25519 always starts with "z6Mk".
    expect(multibase.startsWith("z6Mk")).toBe(true);
    const decoded = decodeMultikey(multibase);
    expect(decoded.keyType).toBe("Ed25519");
    expect([...decoded.rawPublicKey]).toEqual([...raw]);
  });

  it("rejects a wrongly sized Ed25519 key", () => {
    expect(() => encodeEd25519Multikey(new Uint8Array(31))).toThrow(/32 bytes/);
  });

  it("rejects an unknown multicodec prefix", () => {
    const bogus = encodeMultibaseBase58btc(Uint8Array.of(0x12, 0x00, 1, 2, 3));
    expect(() => decodeMultikey(bogus)).toThrow(/unsupported or malformed/);
  });
});

describe("EC Multikey", () => {
  const PREFIX = { "P-256": [0x80, 0x24], "P-384": [0x81, 0x24] } as const;

  function encode(curve: "P-256" | "P-384", point: Uint8Array): string {
    return encodeMultibaseBase58btc(Uint8Array.of(...PREFIX[curve], ...point));
  }

  for (const curve of ["P-256", "P-384"] as const) {
    it(`expands a compressed ${curve} key to the raw point`, async () => {
      // Several keys, so that both parities of y occur.
      for (let i = 0; i < 8; i++) {
        const pair = (await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: curve },
          true,
          ["sign", "verify"],
        )) as CryptoKeyPair;
        const raw = new Uint8Array(
          (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
        );
        const size = (raw.length - 1) / 2;
        const compressed = Uint8Array.of(
          raw[raw.length - 1]! & 1 ? 0x03 : 0x02,
          ...raw.slice(1, 1 + size),
        );
        const decoded = decodeMultikey(encode(curve, compressed));
        expect(decoded.keyType).toBe(curve);
        expect([...decoded.rawPublicKey]).toEqual([...raw]);
      }
    });
  }

  it("rejects a point that is not on the curve", () => {
    // x = 1 has no y on P-256; x = 2^256 - 1 is not below the prime.
    const noY = new Uint8Array(33);
    noY[0] = 0x02;
    noY[32] = 1;
    expect(() => decodeMultikey(encode("P-256", noY))).toThrow(/not on its/);
    const tooLarge = new Uint8Array(33).fill(0xff);
    tooLarge[0] = 0x02;
    expect(() => decodeMultikey(encode("P-256", tooLarge))).toThrow(
      /not on its/,
    );
  });

  it("rejects an uncompressed or wrongly sized key", () => {
    const marker = new Uint8Array(33);
    marker[0] = 0x04;
    expect(() => decodeMultikey(encode("P-256", marker))).toThrow(
      /not a compressed/,
    );
    expect(() => decodeMultikey(encode("P-256", new Uint8Array(65)))).toThrow(
      /unsupported or malformed/,
    );
  });
});
