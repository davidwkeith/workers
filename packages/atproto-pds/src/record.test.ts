import { describe, expect, it } from "vitest";

import { decodeCbor, encodeCbor } from "./cbor.js";
import { CID, DAG_CBOR_CODEC, RAW_CODEC } from "./cid.js";
import {
  atUri,
  cborToJson,
  extractBlobCids,
  jsonToCbor,
  recordPath,
  recordToCbor,
  type JsonValue,
} from "./record.js";

describe("record JSON ⇄ DAG-CBOR", () => {
  it("round-trips a plain lexicon record", () => {
    const record = {
      $type: "app.bsky.feed.post",
      text: "hello world",
      createdAt: "2026-06-20T00:00:00.000Z",
      langs: ["en"],
      count: 3,
    };
    const cbor = jsonToCbor(record);
    expect(cborToJson(cbor)).toEqual(record);
  });

  it("maps $link to a CID and back", async () => {
    const cid = await CID.create(DAG_CBOR_CODEC, encodeCbor({ a: 1 }));
    const json = { subject: { $link: cid.toString() } };
    const cbor = jsonToCbor(json) as { subject: CID };
    expect(cbor.subject).toBeInstanceOf(CID);
    expect(cbor.subject.toString()).toBe(cid.toString());
    expect(cborToJson(cbor)).toEqual(json);
  });

  it("maps $bytes to raw bytes and back", () => {
    const json = { blob: { $bytes: "AAEC" } };
    const cbor = jsonToCbor(json) as { blob: Uint8Array };
    expect(cbor.blob).toBeInstanceOf(Uint8Array);
    expect([...cbor.blob]).toEqual([0, 1, 2]);
    expect(cborToJson(cbor)).toEqual(json);
  });

  it("stores a __proto__ key as data without polluting the prototype", () => {
    // JSON.parse creates `__proto__` as an own property (no setter), matching
    // the hostile shape an XRPC client could send as a record.
    const json = JSON.parse('{"__proto__": { "polluted": true }, "ok": 1}');
    const cbor = jsonToCbor(json);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // The result keeps the standard prototype; `__proto__` is an own data key.
    expect(Object.getPrototypeOf(cbor)).toBe(Object.prototype);
    expect(cborToJson(cbor)).toHaveProperty("ok", 1);
  });

  it("builds repository paths and at:// URIs", () => {
    expect(recordPath("app.bsky.feed.post", "abc")).toBe(
      "app.bsky.feed.post/abc",
    );
    expect(atUri("did:web:a", "app.bsky.feed.post", "abc")).toBe(
      "at://did:web:a/app.bsky.feed.post/abc",
    );
  });

  it("extracts blob ref CIDs from a record (and ignores non-blobs)", async () => {
    const blobCid = await CID.create(RAW_CODEC, encodeCbor({ b: 1 }));
    const otherCid = await CID.create(DAG_CBOR_CODEC, encodeCbor({ o: 2 }));
    const record = jsonToCbor({
      $type: "app.bsky.actor.profile",
      displayName: "Alice",
      avatar: {
        $type: "blob",
        ref: { $link: blobCid.toString() },
        mimeType: "image/png",
        size: 1234,
      },
      // A nested blob, plus a plain CID link that is NOT a blob ref.
      pinned: { subject: { $link: otherCid.toString() } },
      banners: [
        {
          $type: "blob",
          ref: { $link: blobCid.toString() },
          mimeType: "image/png",
          size: 1,
        },
      ],
    });
    const cids = extractBlobCids(record);
    expect(cids).toContain(blobCid.toString());
    expect(cids).not.toContain(otherCid.toString());
    expect(cids).toHaveLength(2); // one in avatar, one in banners[]
  });

  it("returns no blob CIDs for a record without blobs", () => {
    expect(
      extractBlobCids(jsonToCbor({ $type: "app.bsky.feed.post", text: "hi" })),
    ).toEqual([]);
  });
});

describe("the data model checks on an incoming record", () => {
  const blobLink =
    "bafkreiccldh766hwcnuxnf2wh6jgzepf2nlu2lvcllt63eww5p6chi4ity";
  const dataLink =
    "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a";
  const blob = {
    $type: "blob",
    ref: { $link: blobLink },
    mimeType: "image/jpeg",
    size: 1,
  };

  it("accepts a complete blob, also an empty one", () => {
    expect(() =>
      jsonToCbor({ a: blob, b: { ...blob, size: 0 } }),
    ).not.toThrow();
  });

  // The published files have one or two cases for each rule. These are the rest.
  const refused: [string, JsonValue, string][] = [
    ["a float", { a: [1, 1.5] }, "record.a[1]: floats are not allowed"],
    ["a large integer", { a: 2 ** 53 }, "record.a: an integer must fit"],
    ["bytes that are not base64", { a: { $bytes: "!" } }, "must be base64"],
    [
      "a link with another codec",
      // The same digest under dag-pb (0x70).
      {
        a: {
          $link: "bafybeidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
        },
      },
      "codec",
    ],
    [
      "a blob with a link to a record",
      { a: { ...blob, ref: { $link: dataLink } } },
      "record.a: blob `ref`",
    ],
    ["a blob with a text ref", { a: { ...blob, ref: blobLink } }, "blob `ref`"],
    ["a blob with no type", { a: { ...blob, mimeType: "" } }, "`mimeType`"],
    ["a blob with a negative size", { a: { ...blob, size: -1 } }, "`size`"],
  ];
  for (const [name, json, message] of refused) {
    it(`refuses ${name}`, () => {
      expect(() => jsonToCbor(json)).toThrow(message);
    });
  }

  it("refuses a link whose header hides a digest of 31 bytes", () => {
    // `raw` in two bytes (d5 00) makes room for the shorter digest: 36 in all.
    const bytes = new Uint8Array(36);
    bytes.set([0x01, 0xd5, 0x00, 0x12, 0x1f]);
    const link = new CID(bytes, RAW_CODEC).toString();
    expect(CID.parse(link).codec).toBe(RAW_CODEC);
    expect(() => jsonToCbor({ a: { $link: link } })).toThrow("SHA-256");
  });

  it("refuses a record with too many nested levels, not one at the limit", () => {
    const nested = (levels: number): JsonValue =>
      JSON.parse("[".repeat(levels) + "]".repeat(levels)) as JsonValue;
    const atLimit = jsonToCbor(nested(128));
    expect(cborToJson(decodeCbor(encodeCbor(atLimit)))).toEqual(nested(128));
    for (const levels of [129, 5000]) {
      expect(() => jsonToCbor(nested(levels))).toThrow(
        "record: more than 128 nested levels",
      );
    }
  });

  it("takes the collection as the $type of a record that has none", () => {
    expect(
      cborToJson(recordToCbor("com.example.note", { text: "hi" })),
    ).toEqual({ $type: "com.example.note", text: "hi" });
  });

  it("refuses a record with the $type of another collection", () => {
    expect(() =>
      recordToCbor("com.example.note", { $type: "com.example.other" }),
    ).toThrow("`$type` must be `com.example.note`");
  });

  it("refuses a list as a record", () => {
    expect(() => recordToCbor("com.example.note", [])).toThrow(
      "record: must be an object",
    );
  });
});
