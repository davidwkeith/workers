import { describe, expect, it } from "vitest";

import {
  isMediaType,
  mediaTypeEssence,
  SNIFF_BYTES,
  sniffMediaType,
} from "./media-type.js";

/** One byte for each character of `text`. */
const bytes = (text: string): Uint8Array =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));

/** An `ftyp` box with these brands, the main one first. */
function ftyp(main: string, ...others: string[]): string {
  const size = 16 + 4 * others.length;
  return `\0\0\0${String.fromCharCode(size)}ftyp${main}\0\0\0\0${others.join("")}`;
}

/** An MP3 with no ID3 tag: two frames with this header, `length` bytes long. */
function mp3(header: number[], length: number): Uint8Array {
  const file = new Uint8Array(length * 2);
  file.set(header, 0);
  file.set(header, length);
  return file;
}

describe("sniffMediaType", () => {
  it.each([
    ["image/jpeg", "\xff\xd8\xff\xe0"],
    ["image/png", "\x89PNG\r\n\x1a\n"],
    ["image/gif", "GIF87a"],
    ["image/gif", "GIF89a"],
    ["image/webp", "RIFF\n\0\0\0WEBPVP8 "],
    ["image/avif", ftyp("avif", "mif1", "miaf")],
    ["image/avif", ftyp("mif1", "avif", "miaf")],
    ["image/avif", ftyp("avis", "msf1", "mp41")],
    ["video/mp4", ftyp("mp42", "isom")],
    ["video/mp4", ftyp("isom", "iso2", "avc1", "mp41")],
    // Not in the standard: no `mp4` brand.
    ["video/mp4", ftyp("isom")],
    ["video/mp4", ftyp("iso5", "hlsf")],
    ["video/mp4", ftyp("M4V ", "M4A ")],
    ["audio/mpeg", "ID3\x04\0\0"],
  ])("finds %s (%j)", (type, start) => {
    expect(sniffMediaType(bytes(start))).toBe(type);
    expect(sniffMediaType(bytes(start + "\0".repeat(3000)))).toBe(type);
  });

  it.each([
    // MPEG 1: 144 * 128,000 / 44,100, without and with the padding byte.
    ["128 kbit/s at 44.1 kHz", [0xff, 0xfb, 0x90, 0x00], 417],
    ["the same, padded", [0xff, 0xfb, 0x92, 0x00], 418],
    // The longest frame there is; the next header ends at SNIFF_BYTES.
    ["320 kbit/s at 32 kHz", [0xff, 0xfb, 0xea, 0x00], SNIFF_BYTES - 4],
    ["MPEG 2, 64 kbit/s at 22.05 kHz", [0xff, 0xf3, 0x80, 0x00], 208],
    ["MPEG 2.5, 8 kbit/s at 8 kHz", [0xff, 0xe3, 0x18, 0x00], 72],
  ])("finds an MP3 with no tag: %s", (_name, header, length) => {
    expect(sniffMediaType(mp3(header, length))).toBe("audio/mpeg");
    // The next frame is not where this one ends.
    expect(sniffMediaType(mp3(header, length - 1))).toBeNull();
  });

  it.each([
    ["nothing", ""],
    ["a web page", "<!doctype html><title>x</title>"],
    ["an SVG", '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ["a PDF", "%PDF-1.7"],
    ["a BMP", "BM\0\0\0\0"],
    ["half a signature", "\x89PNG"],
    ["a WAVE", "RIFF\0\0\0\0WAVEfmt "],
    ["a HEIC with an mp4 brand", ftyp("heic", "mif1", "heic", "mp41")],
    ["a QuickTime video", ftyp("qt  ", "qt  ")],
    ["a QuickTime video with an mp4 brand", ftyp("qt  ", "mp42")],
    ["an M4A sound", ftyp("M4A ", "M4A ", "mp42", "isom")],
    ["an M4B audio book", ftyp("M4B ", "mp42", "isom")],
    ["a camera's raw picture", ftyp("crx ", "crx ", "isom")],
    [
      "an `ftyp` box that is longer than the file",
      "\0\0\xff\0ftypmp42\0\0\0\0",
    ],
    ["an `ftyp` box of an impossible size", "\0\0\0\x11ftypmp42\0\0\0\0\0"],
    ["a cut `ftyp` box", "\0\0\0\x08ftypmp4"],
    ["an MPEG layer II frame", "\xff\xfd\x90\0".repeat(400)],
    ["an AAC stream", "\xff\xf1\x50\x80".repeat(400)],
    ["a frame with no bit rate", "\xff\xfb\0\0".repeat(400)],
    ["a frame with impossible rates", "\xff\xfb\xfc\0".repeat(400)],
  ])("finds no type for %s", (_name, start) => {
    expect(sniffMediaType(bytes(start))).toBeNull();
  });

  it("reads a view into a larger buffer", () => {
    const whole = bytes(`junk${ftyp("mp42", "isom")}`);
    expect(sniffMediaType(whole.subarray(4))).toBe("video/mp4");
  });
});

describe("mediaTypeEssence", () => {
  it.each([
    ["image/png", "image/png"],
    [" Image/PNG ; charset=binary", "image/png"],
    ["", ""],
  ])("reads %j as %j", (value, essence) => {
    expect(mediaTypeEssence(value)).toBe(essence);
  });
});

describe("isMediaType", () => {
  it("knows only the types that are served inline", () => {
    expect(isMediaType("image/png")).toBe(true);
    expect(isMediaType("image/svg+xml")).toBe(false);
    expect(isMediaType("toString")).toBe(false);
  });
});
