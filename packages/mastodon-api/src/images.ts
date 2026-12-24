/**
 * Read an uploaded picture and take the private data out of it.
 *
 * A photo from a phone can hold the place where it was taken, the owner's name
 * and the phone's serial number. This module keeps only the parts of the file
 * that are necessary to show the picture (a list of what may stay, not of what
 * must go), and drops all that comes after the end of the picture. The pixels
 * are not decoded or changed.
 *
 * Pure: bytes in, bytes out. The type comes from the bytes and never from what
 * the client says.
 */

/** The accepted types, each with the extension of its files. */
export const IMAGE_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;

export type ImageType = keyof typeof IMAGE_TYPES;

export interface CleanImage {
  readonly mediaType: ImageType;
  /** In pixels, as a viewer shows it (after the EXIF rotation). */
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
}

/** The file is not a complete picture of its type. */
class InvalidImage extends Error {}

/**
 * The file while it is read. What stays is moved towards the start in the same
 * buffer, because a second copy of each upload is too much for a Worker's
 * memory. So `keep` must be called in the order of the file, and what is before
 * its last end must not be read again.
 */
class Picture {
  /** The end of what is kept. */
  end = 0;
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    // A read after the end of the file throws a `RangeError`.
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  keep(from: number, to: number): void {
    if (to > this.bytes.length) throw new InvalidImage();
    if (from !== this.end) this.bytes.copyWithin(this.end, from, to);
    this.end += to - from;
  }

  /** Whether the ASCII `text` is at `at`. */
  has(at: number, text: string): boolean {
    for (let i = 0; i < text.length; i += 1) {
      if (this.bytes[at + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  /** The four letters of a chunk's name. */
  name(at: number): string {
    return String.fromCharCode(...this.bytes.subarray(at, at + 4));
  }
}

type Size = readonly [width: number, height: number];

/** An EXIF segment that holds only the orientation. */
const orientationSegment = (orientation: number): number[] => [
  ...[0xff, 0xe1, 0, 34],
  ...[0x45, 0x78, 0x69, 0x66, 0, 0], // "Exif"
  ...[0x4d, 0x4d, 0, 42, 0, 0, 0, 8], // TIFF header, big-endian
  ...[0, 1], // one entry: tag 0x0112, one SHORT
  ...[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0],
  ...[0, 0, 0, 0], // no more entries
];

/** How to turn the picture (1 to 8), from the EXIF data at `tiff`. */
function exifOrientation(view: DataView, tiff: number, end: number): number {
  const little = view.getUint16(tiff) === 0x4949;
  const entries = tiff + view.getUint32(tiff + 4, little);
  if (entries + 2 > end) return 1;
  const count = view.getUint16(entries, little);
  for (let i = 0; i < count; i += 1) {
    const entry = entries + 2 + i * 12;
    if (entry + 12 > end) return 1;
    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/** Whether a JPEG segment is necessary to show the picture. */
function isJpegPicturePart(
  file: Picture,
  marker: number,
  at: number,
  length: number,
): boolean {
  switch (marker) {
    case 0xe0:
      // With exactly this length it has no small copy of the picture, which
      // can show what the owner cut off.
      return length === 16 && file.has(at + 4, "JFIF\0");
    case 0xe2:
      return file.has(at + 4, "ICC_PROFILE\0");
    case 0xee:
      return length === 14 && file.has(at + 4, "Adobe");
    case 0xdb: // quantization tables
    case 0xdc: // number of lines
    case 0xdd: // restart interval
      return true;
    default:
      // 0xc0 to 0xcf: frame headers and entropy tables. The rest is
      // application data and comments.
      return marker >= 0xc0 && marker <= 0xcf;
  }
}

function cleanJpeg(file: Picture): Size {
  const { bytes, view } = file;
  let size: Size | undefined;
  let orientation = 0;
  let scans = 0;
  file.keep(0, 2);
  let at = 2;
  for (;;) {
    if (view.getUint8(at) !== 0xff) throw new InvalidImage();
    while (view.getUint8(at + 1) === 0xff) at += 1;
    const marker = view.getUint8(at + 1);
    if (marker === 0xd9) {
      if (!size || scans === 0) throw new InvalidImage();
      file.keep(at, at + 2);
      return orientation >= 5 ? [size[1], size[0]] : size;
    }
    const length = view.getUint16(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > bytes.length) throw new InvalidImage();

    if (marker === 0xda) {
      // The data of a scan has no length. It ends at the first marker that is
      // not a restart or an escaped 0xff.
      let next = end;
      for (;;) {
        next = bytes.indexOf(0xff, next);
        if (next < 0) throw new InvalidImage();
        const code = view.getUint8(next + 1);
        if (code === 0 || (code >= 0xd0 && code <= 0xd7)) next += 2;
        else if (code === 0xff) next += 1;
        else break;
      }
      scans += 1;
      file.keep(at, next);
      at = next;
      continue;
    }
    if (marker === 0xe1 && orientation === 0 && file.has(at + 4, "Exif\0\0")) {
      orientation = exifOrientation(view, at + 10, end);
      const segment = orientationSegment(orientation);
      // Without it, a photo that was taken upright can show on its side.
      if (orientation > 1 && end - at >= segment.length) {
        bytes.set(segment, file.end);
        file.end += segment.length;
      }
    } else if (isJpegPicturePart(file, marker, at, length)) {
      const isTable = marker === 0xc4 || marker === 0xc8 || marker === 0xcc;
      if (marker >= 0xc0 && marker <= 0xcf && !isTable) {
        size = [view.getUint16(at + 7), view.getUint16(at + 5)];
      }
      file.keep(at, end);
    }
    at = end;
  }
}

const PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";

/** The picture, its colors and its animation; not text, time or EXIF. */
const PNG_CHUNKS: ReadonlySet<string> = new Set([
  ...["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "bKGD", "pHYs", "sBIT"],
  ...["cHRM", "gAMA", "iCCP", "sRGB", "cICP", "mDCV", "cLLI"],
  ...["acTL", "fcTL", "fdAT"],
]);

function cleanPng(file: Picture): Size {
  const { view } = file;
  if (!file.has(12, "IHDR")) throw new InvalidImage();
  const size: Size = [view.getUint32(16), view.getUint32(20)];
  file.keep(0, 8);
  let hasPicture = false;
  let at = 8;
  for (;;) {
    const name = file.name(at + 4);
    const end = at + 12 + view.getUint32(at);
    if (PNG_CHUNKS.has(name)) file.keep(at, end);
    if (name === "IDAT") hasPicture = true;
    if (name === "IEND") {
      if (!hasPicture) throw new InvalidImage();
      return size;
    }
    at = end;
  }
}

function cleanGif(file: Picture): Size {
  const { view } = file;
  const size: Size = [view.getUint16(6, true), view.getUint16(8, true)];
  const colorTable = (packed: number): number =>
    packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0;
  /** The end of the data blocks that start at `at`. */
  const blocksEnd = (at: number): number => {
    let next = at;
    for (;;) {
      const length = view.getUint8(next);
      next += length + 1;
      if (length === 0) return next;
    }
  };
  let at = 13 + colorTable(view.getUint8(10));
  file.keep(0, at);
  let hasPicture = false;
  for (;;) {
    const kind = view.getUint8(at);
    let end: number;
    if (kind === 0x3b) {
      if (!hasPicture) throw new InvalidImage();
      file.keep(at, at + 1);
      return size;
    } else if (kind === 0x2c) {
      end = blocksEnd(at + 11 + colorTable(view.getUint8(at + 9)));
      file.keep(at, end);
      hasPicture = true;
    } else if (kind === 0x21) {
      end = blocksEnd(at + 2);
      const label = view.getUint8(at + 1);
      // How long a frame shows, and how often an animation repeats.
      const isPicturePart =
        label === 0xf9 ||
        (label === 0xff &&
          end - at === 19 &&
          (file.has(at + 3, "NETSCAPE2.0") || file.has(at + 3, "ANIMEXTS1.0")));
      if (isPicturePart) file.keep(at, end);
    } else {
      throw new InvalidImage();
    }
    at = end;
  }
}

const WEBP_CHUNKS: ReadonlySet<string> = new Set([
  ...["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"],
]);

/** The size that a WebP chunk gives, if it is one that gives it. */
function webpSize(file: Picture, name: string, data: number): Size | undefined {
  const { view } = file;
  if (name === "VP8X") {
    const uint24 = (at: number): number =>
      view.getUint16(at, true) + view.getUint8(at + 2) * 0x10000;
    return [uint24(data + 4) + 1, uint24(data + 7) + 1];
  }
  if (name === "VP8L") {
    const packed = view.getUint32(data + 1, true);
    return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
  }
  if (name === "VP8 ") {
    return [
      view.getUint16(data + 6, true) & 0x3fff,
      view.getUint16(data + 8, true) & 0x3fff,
    ];
  }
  return undefined;
}

function cleanWebp(file: Picture): Size {
  const { bytes, view } = file;
  const fileEnd = 8 + view.getUint32(4, true);
  if (fileEnd > bytes.length) throw new InvalidImage();
  file.keep(0, 12);
  let size: Size | undefined;
  let hasPicture = false;
  let at = 12;
  while (at < fileEnd) {
    const name = file.name(at);
    const length = view.getUint32(at + 4, true);
    if (at + 8 + length > fileEnd) throw new InvalidImage();
    // A chunk with an odd length has one more byte, which some files leave out
    // at their end.
    const end = Math.min(at + 8 + length + (length % 2), fileEnd);
    size ??= webpSize(file, name, at + 8);
    if (name === "VP8 " || name === "VP8L" || name === "ANMF") {
      hasPicture = true;
    }
    if (WEBP_CHUNKS.has(name)) {
      const flags = file.end + 8;
      file.keep(at, end);
      // The file says here that it has EXIF and XMP data. It has none now.
      if (name === "VP8X") view.setUint8(flags, view.getUint8(flags) & ~0x0c);
    }
    at = end;
  }
  if (!size || !hasPicture) throw new InvalidImage();
  view.setUint32(4, file.end - 8, true);
  return size;
}

/**
 * The picture in `bytes` without its private data, or `null` when it is not a
 * complete picture of an accepted type. It changes `bytes`, and the result is a
 * part of the same buffer.
 */
export function cleanImage(bytes: Uint8Array): CleanImage | null {
  const file = new Picture(bytes);
  let mediaType: ImageType;
  let clean: (file: Picture) => Size;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    [mediaType, clean] = ["image/jpeg", cleanJpeg];
  } else if (file.has(0, PNG_SIGNATURE)) {
    [mediaType, clean] = ["image/png", cleanPng];
  } else if (file.has(0, "GIF87a") || file.has(0, "GIF89a")) {
    [mediaType, clean] = ["image/gif", cleanGif];
  } else if (file.has(0, "RIFF") && file.has(8, "WEBP")) {
    [mediaType, clean] = ["image/webp", cleanWebp];
  } else {
    return null;
  }
  try {
    const [width, height] = clean(file);
    if (width === 0 || height === 0) return null;
    return { mediaType, width, height, bytes: bytes.subarray(0, file.end) };
  } catch (error) {
    if (error instanceof InvalidImage || error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}
