// Contracts §130: the type of an uploaded file comes from its bytes, not from the client's label.
// A multipart part's `Content-Type` is the client's word, and the shipped runtime does not even keep
// it: Bun's `formData()` ignores the header and guesses from a case-sensitive table of extensions
// and a sniff of JPEG / PNG / GIF (`IMG_0001.HEIC` and `MANUAL.PDF` arrive as `""`, a PNG named
// `photo.jpg` as `image/jpeg`), while Node (the test gate) reports the header. So the server reads
// the magic numbers itself and the answer is the same on every runtime and OS. Pure functions, no I/O.

/**
 * The raster images of the problem report (contracts §22): the only types a photo may have.
 * `image/svg+xml` is not among them on purpose: an SVG can carry script, and a blob is served from the
 * app's own origin with its stored type.
 */
export const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/avif",
] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

/** ISO-BMFF brands (`ftyp` box) that name an image type; the specific ones win over `mif1` / `msf1`. */
const SPECIFIC_BRANDS = new Map<string, ImageType>([
  ["heic", "image/heic"],
  ["heix", "image/heic"],
  ["hevc", "image/heic"],
  ["hevx", "image/heic"],
  ["avif", "image/avif"],
  ["avis", "image/avif"],
]);
const GENERIC_BRANDS = new Map<string, ImageType>([
  ["mif1", "image/heif"],
  ["msf1", "image/heif"],
]);

/** The compatible brands of an `ftyp` box are read from byte 16 up to this offset at most. */
const FTYP_SCAN_END = 64;

function startsWith(bytes: Uint8Array, at: number, signature: readonly number[]): boolean {
  if (bytes.length < at + signature.length) return false;
  return signature.every((byte, i) => bytes[at + i] === byte);
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  let out = "";
  for (let i = at; i < at + length; i++) out += String.fromCharCode(bytes[i] ?? 0);
  return out;
}

/** The brands of an ISO-BMFF file: the major brand, then the compatible ones; empty when not `ftyp`. */
function brandsOf(bytes: Uint8Array): string[] {
  if (bytes.length < 12 || ascii(bytes, 4, 4) !== "ftyp") return [];
  const brands = [ascii(bytes, 8, 4)];
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const end = Math.min(size, FTYP_SCAN_END, bytes.length);
  for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(bytes, at, 4));
  return brands;
}

/**
 * The image type named by the magic numbers, nothing else; null for anything else (an SVG, a PDF,
 * bytes shorter than their signature).
 */
export function sniffImageType(bytes: Uint8Array): ImageType | null {
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  const brands = brandsOf(bytes);
  for (const brand of brands) {
    const specific = SPECIFIC_BRANDS.get(brand);
    if (specific) return specific;
  }
  for (const brand of brands) {
    const generic = GENERIC_BRANDS.get(brand);
    if (generic) return generic;
  }
  return null;
}

/**
 * The containers a voice note may have (contracts §161): what the recorders of the browsers write —
 * Safari and the iPhone app's web view MP4, Chrome WebM (and MP4 from version 126), Firefox Ogg.
 * Never `audio/mpeg` or WAV: nothing records them, and each is one more thing to sniff and to play.
 */
export const AUDIO_TYPES = ["audio/mp4", "audio/webm", "audio/ogg"] as const;

export type AudioType = (typeof AUDIO_TYPES)[number];

/** The brands that make an ISO-BMFF file an image rather than a recording (the §130 lists). */
const IMAGE_BRANDS: ReadonlySet<string> = new Set([
  ...SPECIFIC_BRANDS.keys(),
  ...GENERIC_BRANDS.keys(),
]);

/** How far into the file the sniffers look: a header, never a scan of the recording. */
export const AUDIO_SNIFF_BYTES = 64;

/**
 * The size of an EBML variable-length integer starting at `at` (1 to 8 bytes, the leading zeros of
 * the first byte), or 0 when the byte is 0 or the bytes end.
 */
function vintLength(bytes: Uint8Array, at: number): number {
  const first = bytes[at];
  if (first === undefined || first === 0) return 0;
  return Math.clz32(first) - 23;
}

/** The value of an EBML size at `at` of `length` bytes (the marker bit removed); null when unknown or too long. */
function vintValue(bytes: Uint8Array, at: number, length: number): number | null {
  let value = (bytes[at] ?? 0) & (0xff >> length);
  let unknown = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const b = bytes[at + i] ?? 0;
    if (b !== 0xff) unknown = false;
    value = value * 256 + b;
  }
  return unknown || value > 2 ** 31 ? null : value;
}

/**
 * The `DocType` of a WebM / Matroska file: the EBML header element (`1A 45 DF A3`) holds elements
 * of an id (1–4 bytes) and a size; `DocType` is `42 82`. Null when the magic is not there, the
 * header is cut off before a `DocType`, or a size does not fit in the bytes read.
 */
function ebmlDocType(bytes: Uint8Array): string | null {
  if (!startsWith(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const sizeLength = vintLength(bytes, 4);
  if (sizeLength === 0) return null;
  const headerSize = vintValue(bytes, 4, sizeLength);
  if (headerSize === null) return null;
  let at = 4 + sizeLength;
  const end = Math.min(at + headerSize, bytes.length);
  while (at < end) {
    const idLength = vintLength(bytes, at);
    if (idLength === 0 || idLength > 4) return null;
    const id = bytes.slice(at, at + idLength);
    at += idLength;
    const lengthLength = vintLength(bytes, at);
    if (lengthLength === 0) return null;
    const size = vintValue(bytes, at, lengthLength);
    at += lengthLength;
    if (size === null || at + size > bytes.length) return null;
    if (id.length === 2 && id[0] === 0x42 && id[1] === 0x82) return ascii(bytes, at, size);
    at += size;
  }
  return null;
}

/**
 * The voice-note type named by the header, nothing else; null for anything else (an image, a PDF,
 * MP3, WAV, HTML, Matroska video, bytes shorter than their signature). Reads at most
 * `AUDIO_SNIFF_BYTES`. MP4: an `ftyp` box and no image brand (Safari's writer is fragmented MP4
 * whose brand is not fixed, so the brand is not asked for). WebM: the EBML header with the `DocType`
 * `webm`. Ogg: `OggS` followed by an Opus or Vorbis identification header.
 */
export function sniffAudioType(bytes: Uint8Array): AudioType | null {
  const head = bytes.subarray(0, AUDIO_SNIFF_BYTES);
  const brands = brandsOf(head);
  if (brands.length > 0) return brands.some((b) => IMAGE_BRANDS.has(b)) ? null : "audio/mp4";
  if (ebmlDocType(head) === "webm") return "audio/webm";
  if (ascii(head, 0, 4) === "OggS") {
    const text = ascii(head, 0, head.length);
    if (text.includes("OpusHead") || text.includes("\x01vorbis")) return "audio/ogg";
  }
  return null;
}

/**
 * The type a voice note is stored with (`POST /blobs/:sha/complete`): the sniffed audio type when the
 * declared one says `audio/*` (case-folded, parameters ignored) and the bytes agree; `null` when it
 * says `audio/*` and they do not (refused); `undefined` when it says anything else (not this rule).
 */
export function voiceNoteType(declared: string, bytes: Uint8Array): AudioType | null | undefined {
  const bare = declared.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!bare.startsWith("audio/")) return undefined;
  return sniffAudioType(bytes);
}

/** A photo's type (`/api/report`, the contractor's photos): the sniffed image type, else null = refused. */
export function photoType(bytes: Uint8Array): ImageType | null {
  return sniffImageType(bytes);
}

/** The file-name extensions a document may be recognised by (the contracts §61.1 list and the Office trio). */
const EXTENSION_TYPES = new Map<string, string>([
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["txt", "text/plain"],
  ["log", "text/plain"],
  ["csv", "text/csv"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);

const GENERIC_TYPE = "application/octet-stream";

/**
 * A restricted document's type (contracts §50, §130): the sniffed image type when the bytes are an
 * image; else the client's type when it says something; else the extension of the name; else the
 * generic `application/octet-stream`.
 */
export function documentType(declared: string, name: string, bytes: Uint8Array): string {
  const sniffed = sniffImageType(bytes);
  if (sniffed) return sniffed;
  const label = declared.trim();
  if (label !== "" && label.toLowerCase() !== GENERIC_TYPE) return label;
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf(".");
  const byName = dot < 0 ? undefined : EXTENSION_TYPES.get(trimmed.slice(dot + 1).toLowerCase());
  return byName ?? GENERIC_TYPE;
}
