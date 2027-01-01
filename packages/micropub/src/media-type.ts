/**
 * The type of an uploaded file, found from its first bytes and not from what
 * the client says.
 *
 * The byte patterns are those of the WHATWG MIME Sniffing standard, for the
 * types that the media endpoint serves inline. There are three differences,
 * because a file that matches nothing can be refused:
 *
 * - AVIF is not in the standard. It is found by the brands of its `ftyp` box.
 * - An MP4 that names only the ISO base format as its main brand (`isom`, for
 *   example) matches too. A HEIC picture, an M4A sound or a QuickTime file
 *   with an `mp4` brand does not.
 * - The frame length of an MP3 is calculated as the MP3 format says. The
 *   standard has its two tables of bit rates the wrong way round.
 *
 * Pure: bytes in, type out.
 *
 * @see https://mimesniff.spec.whatwg.org/
 * @see spec/packages/micropub.md#type-of-an-upload
 */

/**
 * Upload content types mapped to the R2 key extension the generator appends.
 * Doubles as the allowlist of types safe to serve inline (see the handler's
 * blob `GET` route): anything else is served as an opaque
 * `application/octet-stream` attachment.
 */
export const MEDIA_EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "audio/mpeg": ".mp3",
} as const;

/** A type that the media endpoint serves inline. */
export type MediaType = keyof typeof MEDIA_EXTENSIONS;

/**
 * How many bytes of a file {@link sniffMediaType} needs: the length of the
 * standard's "resource header". The longest MP3 frame and the header of the
 * next one fit in exactly this many.
 */
export const SNIFF_BYTES = 1445;

/** The type in a `Content-Type` value: lower case, without its parameters. */
export function mediaTypeEssence(contentType: string): string {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

/** Whether `type` is one that the media endpoint serves inline. */
export function isMediaType(type: string): type is MediaType {
  return Object.hasOwn(MEDIA_EXTENSIONS, type);
}

/** What a file starts with, one character for each byte. */
const SIGNATURES: readonly (readonly [string, MediaType])[] = [
  ["GIF87a", "image/gif"],
  ["GIF89a", "image/gif"],
  ["\x89PNG\r\n\x1a\n", "image/png"],
  ["\xff\xd8\xff", "image/jpeg"],
  ["ID3", "audio/mpeg"],
];

/**
 * The type that the first bytes of a file show, or `null` when it is none of
 * {@link MEDIA_EXTENSIONS}. `start` is the first {@link SNIFF_BYTES} bytes, or
 * the whole file when it is shorter.
 */
export function sniffMediaType(start: Uint8Array): MediaType | null {
  const bytes = start.subarray(0, SNIFF_BYTES);
  const text = String.fromCharCode(...bytes);
  for (const [signature, type] of SIGNATURES) {
    if (text.startsWith(signature)) return type;
  }
  if (text.startsWith("RIFF") && text.startsWith("WEBPVP", 8)) {
    return "image/webp";
  }
  if (text.startsWith("ftyp", 4)) return boxType(bytes, text);
  return isMp3(bytes) ? "audio/mpeg" : null;
}

/** The main brands of an MP4 that can have no `mp4` brand. */
const MP4_MAIN_BRAND = /^(?:isom|iso[2-9]|avc1|M4V )$/;

/**
 * The main brands of a sound in an MP4 container (M4A, and the M4B and M4P of
 * audio books and music shops), and of a QuickTime file. Each can have an `mp4`
 * brand too, but is not a `video/mp4`.
 */
const NO_MP4_MAIN_BRAND = /^(?:M4[ABP] |qt {2})$/;

/** The brands of a HEIC or HEIF picture or sequence. */
const HEIF_BRAND = /^(?:hei[cxms]|hev[cxms]|mif1|msf1)$/;

/**
 * AVIF and MP4 files both start with an `ftyp` box: its size, its name, the
 * main brand, a version, and the other brands.
 */
function boxType(bytes: Uint8Array, text: string): MediaType | null {
  if (bytes.length < 12) return null;
  const size = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(0);
  if (size > bytes.length || size % 4 !== 0) return null;
  const main = text.slice(8, 12);
  const brands = [main];
  for (let at = 16; at < size; at += 4) brands.push(text.slice(at, at + 4));
  // First, because an AVIF has the general HEIF brands too.
  if (brands.includes("avif") || brands.includes("avis")) return "image/avif";
  if (brands.some((brand) => HEIF_BRAND.test(brand))) return null;
  if (NO_MP4_MAIN_BRAND.test(main)) return null;
  return MP4_MAIN_BRAND.test(main) ||
    brands.some((brand) => brand.startsWith("mp4"))
    ? "video/mp4"
    : null;
}

/** An MP3 with no ID3 tag: a frame, and the header of another directly after. */
function isMp3(bytes: Uint8Array): boolean {
  const length = mp3FrameLength(bytes, 0);
  return length >= 4 && mp3FrameLength(bytes, length) > 0;
}

/** The bit rates of layer III in kbit/s, by their index in a frame header. */
const MPEG1_KBITS = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MPEG2_KBITS = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
/** The sample rates of MPEG 1 in Hz. MPEG 2 has half, and MPEG 2.5 a quarter. */
const MPEG1_HERTZ = [44_100, 48_000, 32_000];

/** The length of the MP3 frame whose header is at `at`, or `0` for no frame. */
function mp3FrameLength(bytes: Uint8Array, at: number): number {
  const [sync = 0, kind = 0, rates = 0] = bytes.subarray(at, at + 3);
  if (at + 4 > bytes.length || sync !== 0xff || kind < 0xe0) return 0;
  const version = (kind >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
  const layer = (kind >> 1) & 3; // 1: layer III
  if (version === 1 || layer !== 1) return 0;
  const mpeg1 = version === 3;
  // Not in the tables: the index that is not permitted (15, and 3).
  const kbits = (mpeg1 ? MPEG1_KBITS : MPEG2_KBITS)[rates >> 4];
  const hertz = MPEG1_HERTZ[(rates >> 2) & 3];
  if (!kbits || !hertz) return 0;
  const sampleRate = hertz / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const padding = (rates >> 1) & 1;
  return Math.floor(((mpeg1 ? 144 : 72) * kbits * 1000) / sampleRate) + padding;
}
