import { describe, expect, it } from "vitest";

import { cleanImage } from "./images.js";
import { photo, SECRET } from "./test-harness.js";

const ascii = (text: string): number[] =>
  [...text].map((char) => char.charCodeAt(0));
const be32 = (n: number): number[] =>
  [n >>> 24, n >>> 16, n >>> 8, n].map((byte) => byte & 0xff);
const le32 = (n: number): number[] => be32(n).reverse();
const text = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
const clean = (...bytes: number[]) => cleanImage(new Uint8Array(bytes));

const pngChunk = (name: string, data: number[]): number[] => [
  ...[...be32(data.length), ...ascii(name), ...data],
  ...[0, 0, 0, 0], // the checksum, which nothing here reads
];
const PNG = ascii("\x89PNG\r\n\x1a\n");
const IHDR = pngChunk("IHDR", [...be32(300), ...be32(200), 8, 6, 0, 0, 0]);

const webpChunk = (name: string, data: number[]): number[] => [
  ...[...ascii(name), ...le32(data.length), ...data],
  ...(data.length % 2 ? [0] : []),
];
const webp = (...chunks: number[][]): number[] => {
  const body = [...ascii("WEBP"), ...chunks.flat()];
  return [...ascii("RIFF"), ...le32(body.length), ...body];
};
const VP8 = webpChunk("VP8 ", [
  ...[0, 0, 0, 0x9d, 0x01, 0x2a, 0x2c, 0x01, 0xc8, 0x00, 7],
]);

const GIF_HEAD = [...ascii("GIF89a"), 0x2c, 1, 0xc8, 0, 0x80, 0, 0];
const GIF_COLORS = [1, 2, 3, 4, 5, 6];
const GIF_FRAME = [
  ...[0x2c, 0, 0, 0, 0, 0x2c, 1, 0xc8, 0, 0],
  ...[2, 3, 9, 9, 9, 1, 8, 0],
];

describe("cleanImage", () => {
  it("takes the private data out of a JPEG and keeps the picture", () => {
    const original = text(photo());
    const image = cleanImage(photo());
    expect(image).toMatchObject({ mediaType: "image/jpeg" });
    const result = text(image!.bytes);
    expect(original).toContain(SECRET);
    expect(result).not.toContain(SECRET);
    expect(result).not.toContain("Photoshop");
    expect(result).not.toContain("MPF");
    expect(result).toContain("JFIF");
    expect(result).toContain("ICC_PROFILE");
    // From the tables to the end of the picture, byte for byte.
    const picture = original.slice(
      original.indexOf("\xff\xdb"),
      original.lastIndexOf("\xff\xd9") + 2,
    );
    expect(result.endsWith(picture)).toBe(true);
  });

  it("keeps the direction of a JPEG, and gives the size as it shows", () => {
    const turned = cleanImage(photo({ orientation: 6 }))!;
    expect([turned.width, turned.height]).toEqual([2, 4]);
    expect(text(turned.bytes)).toContain(
      "Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06",
    );
    const upright = cleanImage(photo({ orientation: 1 }))!;
    expect([upright.width, upright.height]).toEqual([4, 2]);
    expect(text(upright.bytes)).not.toContain("Exif");
    // Clean again, it stays the same.
    const again = cleanImage(new Uint8Array(turned.bytes))!;
    expect(text(again.bytes)).toBe(text(turned.bytes));
    expect([again.width, again.height]).toEqual([2, 4]);
  });

  it("takes the small copy out of a JPEG header", () => {
    const bytes = [...photo()];
    // A JFIF header with a thumbnail of one pixel.
    bytes.splice(
      ...[2, 18],
      ...[0xff, 0xe0, 0, 19, ...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 1, 1],
      ...[9, 9, 9],
    );
    expect(text(clean(...bytes)!.bytes)).not.toContain("JFIF");
  });

  it("takes text, EXIF and time out of a PNG", () => {
    const kept = [
      ...[...PNG, ...IHDR, ...pngChunk("iCCP", [1]), ...pngChunk("tRNS", [2])],
      ...[...pngChunk("acTL", [3]), ...pngChunk("IDAT", [4, 5])],
      ...pngChunk("IEND", []),
    ];
    const image = clean(
      ...[...PNG, ...IHDR, ...pngChunk("eXIf", ascii(SECRET))],
      ...[...pngChunk("iCCP", [1]), ...pngChunk("tEXt", ascii(SECRET))],
      ...[...pngChunk("tRNS", [2]), ...pngChunk("tIME", ascii(SECRET))],
      ...[...pngChunk("acTL", [3]), ...pngChunk("IDAT", [4, 5])],
      ...[...pngChunk("zzZz", ascii(SECRET)), ...pngChunk("IEND", [])],
      ...ascii(SECRET),
    );
    expect(image).toMatchObject({
      mediaType: "image/png",
      width: 300,
      height: 200,
    });
    expect([...image!.bytes]).toEqual(kept);
  });

  it("takes comments out of a GIF and keeps its animation", () => {
    const loop = [0x21, 0xff, 11, ...ascii("NETSCAPE2.0"), 3, 1, 0, 0, 0];
    const delay = [0x21, 0xf9, 4, 0, 10, 0, 0, 0];
    const secret = [SECRET.length, ...ascii(SECRET), 0];
    const image = clean(
      ...[...GIF_HEAD, ...GIF_COLORS, ...loop, 0x21, 0xfe, ...secret],
      ...[0x21, 0xff, 11, ...ascii("XMP DataXMP"), ...secret],
      ...[...delay, ...GIF_FRAME, ...delay, ...GIF_FRAME, 0x3b],
      ...ascii(SECRET),
    );
    expect(image).toMatchObject({
      mediaType: "image/gif",
      width: 300,
      height: 200,
    });
    expect([...image!.bytes]).toEqual([
      ...[...GIF_HEAD, ...GIF_COLORS, ...loop],
      ...[...delay, ...GIF_FRAME, ...delay, ...GIF_FRAME, 0x3b],
    ]);
  });

  it("takes EXIF and XMP out of a WebP, and says so in its header", () => {
    const vp8x = (flags: number): number[] =>
      webpChunk("VP8X", [flags, 0, 0, 0, 0x2b, 1, 0, 0xc7, 0, 0]);
    const image = clean(
      ...webp(
        vp8x(0x3c),
        webpChunk("ICCP", [1, 2, 3]),
        VP8,
        webpChunk("EXIF", ascii(SECRET)),
        webpChunk("XMP ", ascii(SECRET)),
      ),
      ...ascii(SECRET),
    );
    expect(image).toMatchObject({
      mediaType: "image/webp",
      width: 300,
      height: 200,
    });
    expect([...image!.bytes]).toEqual(
      webp(vp8x(0x30), webpChunk("ICCP", [1, 2, 3]), VP8),
    );
  });

  it("reads the size of each kind of WebP", () => {
    expect(clean(...webp(VP8))).toMatchObject({ width: 300, height: 200 });
    const packed = 299 | (199 << 14);
    expect(
      clean(...webp(webpChunk("VP8L", [0x2f, ...le32(packed), 1]))),
    ).toMatchObject({ width: 300, height: 200 });
  });

  it("refuses what is not a complete picture of a known type", () => {
    const whole = [...photo()];
    const end = text(photo()).lastIndexOf("\xff\xd9");
    for (const bytes of [
      [],
      ascii("<svg onload='alert(1)'/>"),
      ascii("%PDF-1.7"),
      [0, 0, 0, 24, ...ascii("ftypheic")],
      // Every length up to the end marker.
      ...Array.from({ length: end + 1 }, (_, n) => whole.slice(0, n)),
      [...PNG, ...IHDR, ...pngChunk("IEND", [])],
      [...PNG, ...IHDR, ...pngChunk("IDAT", [1])],
      [...GIF_HEAD, ...GIF_COLORS, 0x3b],
      [...GIF_HEAD, ...GIF_COLORS, ...GIF_FRAME],
      webp(webpChunk("EXIF", [1, 2])),
      webp(VP8).slice(0, -4),
    ]) {
      expect(clean(...bytes)).toBeNull();
    }
  });
});
