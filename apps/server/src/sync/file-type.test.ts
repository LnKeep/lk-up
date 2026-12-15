// Contracts §130: an uploaded file's type comes from its bytes. The signatures are written out here
// byte by byte (not through the testkit's builders), so the sniffer is checked against the formats.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AUDIO_SNIFF_BYTES,
  AUDIO_TYPES,
  documentType,
  IMAGE_TYPES,
  photoType,
  sniffAudioType,
  sniffImageType,
  voiceNoteType,
} from "./file-type.ts";
import { ftyp, imageBytes, PNG_1X1 } from "./testkit.ts";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const pad = (head: Uint8Array, length = 64): Uint8Array => {
  const out = new Uint8Array(Math.max(length, head.length));
  out.set(head);
  return out;
};

const PNG_SIGNATURE = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

describe("sniffImageType (contracts §130)", () => {
  it("knows the seven §22 types by their magic numbers", () => {
    expect(sniffImageType(pad(bytes(0xff, 0xd8, 0xff, 0xe1)))).toBe("image/jpeg");
    expect(sniffImageType(pad(PNG_SIGNATURE))).toBe("image/png");
    expect(sniffImageType(pad(text("GIF87a")))).toBe("image/gif");
    expect(sniffImageType(pad(text("GIF89a")))).toBe("image/gif");
    expect(sniffImageType(pad(bytes(...text("RIFF"), 1, 2, 3, 4, ...text("WEBP"))))).toBe(
      "image/webp",
    );
    expect(sniffImageType(ftyp("heic", "mif1", "heic"))).toBe("image/heic");
    expect(sniffImageType(ftyp("mif1", "mif1", "msf1"))).toBe("image/heif");
    expect(sniffImageType(ftyp("avif", "mif1", "miaf"))).toBe("image/avif");
    expect([...IMAGE_TYPES].sort()).toEqual(
      [
        "image/avif",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/jpeg",
        "image/png",
        "image/webp",
      ].sort(),
    );
  });

  it("reads a real PNG, and does not care what the file is called", () => {
    expect(sniffImageType(PNG_1X1)).toBe("image/png");
    // `photo.jpg` holding PNG bytes: the name and the declared type have no say
    expect(documentType("image/jpeg", "photo.jpg", PNG_1X1)).toBe("image/png");
    expect(photoType(PNG_1X1)).toBe("image/png");
  });

  it("names HEIC / HEIF / AVIF by the major brand", () => {
    for (const brand of ["heic", "heix", "hevc", "hevx"]) {
      expect(sniffImageType(ftyp(brand)), brand).toBe("image/heic");
    }
    for (const brand of ["mif1", "msf1"])
      expect(sniffImageType(ftyp(brand)), brand).toBe("image/heif");
    for (const brand of ["avif", "avis"])
      expect(sniffImageType(ftyp(brand)), brand).toBe("image/avif");
  });

  it("finds the brand in the compatible list when the major brand is something else", () => {
    expect(sniffImageType(ftyp("isom", "iso2", "heic"))).toBe("image/heic");
    expect(sniffImageType(ftyp("isom", "avis"))).toBe("image/avif");
    expect(sniffImageType(ftyp("isom", "iso2", "msf1"))).toBe("image/heif");
    // a specific brand wins over the generic `mif1`, whichever is listed first
    expect(sniffImageType(ftyp("mif1", "mif1", "heic"))).toBe("image/heic");
    expect(sniffImageType(ftyp("mif1", "miaf", "avif"))).toBe("image/avif");
    expect(sniffImageType(ftyp("avif", "mif1"))).toBe("image/avif");
  });

  it("looks no further than the ftyp box and the first 64 bytes", () => {
    // a QuickTime / MP4 movie is not an image
    expect(sniffImageType(pad(ftyp("isom", "iso2", "avc1", "mp41")))).toBeNull();
    expect(sniffImageType(pad(ftyp("qt  ")))).toBeNull();
    // a brand listed beyond the box size (here: the box says 16 bytes) is not read
    const closed = pad(ftyp("isom"), 64);
    closed.set(text("heic"), 16);
    expect(sniffImageType(closed)).toBeNull();
    // ... nor one that starts after byte 64
    const far = ftyp("isom", ...Array.from({ length: 12 }, () => "iso2"), "heic");
    expect(far.length).toBeGreaterThan(64);
    expect(sniffImageType(far)).toBeNull();
    // the last brand that fits in the first 64 bytes is read
    const edge = ftyp("isom", ...Array.from({ length: 11 }, () => "iso2"), "heic");
    expect(edge.length).toBe(64);
    expect(sniffImageType(edge)).toBe("image/heic");
  });

  it("answers null for bytes shorter than their signature", () => {
    for (const type of IMAGE_TYPES) {
      const full = imageBytes(type, 0);
      expect(sniffImageType(full), type).toBe(type);
      // the shortest prefix that still carries the whole signature depends on the format; every
      // prefix that cuts into it is refused
      expect(sniffImageType(full.subarray(0, 2)), `${type} /2`).toBeNull();
    }
    expect(sniffImageType(new Uint8Array(0))).toBeNull();
    expect(sniffImageType(bytes(0xff, 0xd8))).toBeNull();
    expect(sniffImageType(PNG_SIGNATURE.subarray(0, 7))).toBeNull();
    expect(sniffImageType(text("GIF89"))).toBeNull();
    expect(sniffImageType(text("RIFF\0\0\0\0WEB"))).toBeNull();
    expect(sniffImageType(ftyp("heic").subarray(0, 11))).toBeNull();
  });

  it("refuses what is not a raster image: SVG, PDF, HTML, RIFF audio, zeros", () => {
    expect(sniffImageType(text('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImageType(text('<?xml version="1.0"?><svg/>'))).toBeNull();
    expect(sniffImageType(text("%PDF-1.4\n"))).toBeNull();
    expect(sniffImageType(text("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImageType(pad(bytes(...text("RIFF"), 0, 0, 0, 0, ...text("WAVE"))))).toBeNull();
    expect(sniffImageType(new Uint8Array(64))).toBeNull();
    expect(sniffImageType(new Uint8Array(64).fill(7))).toBeNull();
  });

  it("reads a view into a larger buffer from the view's own start", () => {
    const outer = new Uint8Array(40);
    outer.set(PNG_SIGNATURE, 10);
    expect(sniffImageType(outer.subarray(10))).toBe("image/png");
    const box = ftyp("heic", "mif1");
    outer.set(box, 4);
    expect(sniffImageType(outer.subarray(4))).toBe("image/heic");
  });
});

describe("photoType (contracts §130)", () => {
  it("is the sniffed type, null for anything that is not a raster image", () => {
    for (const type of IMAGE_TYPES) expect(photoType(imageBytes(type)), type).toBe(type);
    expect(photoType(new Uint8Array(10).fill(7))).toBeNull();
    expect(photoType(text("<svg/>"))).toBeNull();
  });
});

describe("documentType (contracts §130)", () => {
  const PDF = text("%PDF-1.4\n%%EOF\n");

  it("takes the sniffed image type over the declared one and the name", () => {
    expect(documentType("application/pdf", "scan.pdf", PNG_1X1)).toBe("image/png");
    expect(documentType("", "IMG_0001.HEIC", ftyp("heic", "mif1"))).toBe("image/heic");
    expect(documentType("application/octet-stream", "x.bin", imageBytes("image/webp"))).toBe(
      "image/webp",
    );
  });

  it("takes the declared type when it says something", () => {
    expect(documentType("application/pdf", "manual", PDF)).toBe("application/pdf");
    expect(documentType("text/html", "x.html", text("<p>"))).toBe("text/html");
    expect(documentType(" application/zip ", "x.dat", PDF)).toBe("application/zip");
    // a declared type wins over the name
    expect(documentType("text/plain", "notes.pdf", PDF)).toBe("text/plain");
  });

  it("falls back to the extension, upper case included, when the declared type is empty or generic", () => {
    expect(documentType("", "MANUAL.PDF", PDF)).toBe("application/pdf");
    expect(documentType("application/octet-stream", "Manual.Pdf", PDF)).toBe("application/pdf");
    expect(documentType("APPLICATION/OCTET-STREAM", "wiring.pdf", PDF)).toBe("application/pdf");
    expect(documentType("", "  padded name.PDF  ", PDF)).toBe("application/pdf");
    expect(documentType("", "archive.tar.pdf", PDF)).toBe("application/pdf");
  });

  it("has one small table of extensions (contracts §61.1 and the Office trio)", () => {
    const table: Array<[string, string]> = [
      ["a.pdf", "application/pdf"],
      ["a.png", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.JPEG", "image/jpeg"],
      ["a.gif", "image/gif"],
      ["a.webp", "image/webp"],
      ["a.heic", "image/heic"],
      ["a.heif", "image/heif"],
      ["a.avif", "image/avif"],
      ["a.bmp", "image/bmp"],
      ["a.txt", "text/plain"],
      ["a.LOG", "text/plain"],
      ["a.csv", "text/csv"],
      ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ];
    for (const [name, type] of table) {
      // bytes that are no image, so only the name can decide
      expect(documentType("", name, PDF), name).toBe(type);
    }
  });

  it("is application/octet-stream for an unknown or missing extension", () => {
    for (const name of ["", "file", "file.", "report.xyz", "pdf", "constructor", "a.constructor"]) {
      expect(documentType("", name, PDF), name).toBe("application/octet-stream");
    }
    expect(documentType("application/octet-stream", "blob.bin", PDF)).toBe(
      "application/octet-stream",
    );
  });
});

// ----- voice notes (contracts §161.3) -----

/** What Chrome's MediaRecorder writes first for `audio/webm;codecs=opus`, byte by byte. */
const CHROME_WEBM_HEAD = bytes(
  // EBML header, 31 bytes of elements
  0x1a,
  0x45,
  0xdf,
  0xa3,
  0x9f,
  0x42,
  0x86,
  0x81,
  0x01, // EBMLVersion 1
  0x42,
  0xf7,
  0x81,
  0x01, // EBMLReadVersion 1
  0x42,
  0xf2,
  0x81,
  0x04, // EBMLMaxIDLength 4
  0x42,
  0xf3,
  0x81,
  0x08, // EBMLMaxSizeLength 8
  0x42,
  0x82,
  0x84,
  0x77,
  0x65,
  0x62,
  0x6d, // DocType "webm"
  0x42,
  0x87,
  0x81,
  0x04, // DocTypeVersion 4
  0x42,
  0x85,
  0x81,
  0x02, // DocTypeReadVersion 2
  // Segment, unknown size
  0x18,
  0x53,
  0x80,
  0x67,
  0x01,
  0xff,
  0xff,
  0xff,
  0xff,
  0xff,
  0xff,
  0xff,
);

/**
 * What Chromium's MediaRecorder writes first for `audio/mp4` (Playwright's Chromium on the Mac,
 * 2026-10-21, a Web Audio tone): an `ftyp` box of 36 bytes, then `moov`. Its codec is Opus, not AAC.
 */
const CHROMIUM_MP4_HEAD = bytes(
  0x00,
  0x00,
  0x00,
  0x24,
  0x66,
  0x74,
  0x79,
  0x70,
  0x69,
  0x73,
  0x6f,
  0x6d,
  0x00,
  0x00,
  0x02,
  0x00,
  0x69,
  0x73,
  0x6f,
  0x6d,
  0x69,
  0x73,
  0x6f,
  0x36,
  0x69,
  0x73,
  0x6f,
  0x32,
  0x76,
  0x70,
  0x30,
  0x39,
  0x6d,
  0x70,
  0x34,
  0x31,
  0x00,
  0x00,
  0x02,
  0x5d,
  0x6d,
  0x6f,
  0x6f,
  0x76,
  0x00,
  0x00,
  0x00,
  0x78,
  0x6d,
  0x76,
  0x68,
  0x64,
  0x01,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0xe6,
  0xfe,
  0xb9,
  0xc8,
);

/** An EBML header holding a `DocType` of `docType` (and nothing else), then a Segment. */
function ebml(docType: string): Uint8Array {
  const doc = text(docType);
  const elements = bytes(0x42, 0x82, 0x80 | doc.length, ...doc);
  return bytes(0x1a, 0x45, 0xdf, 0xa3, 0x80 | elements.length, ...elements, 0x18, 0x53, 0x80, 0x67);
}

/** The first Ogg page of a stream: 27 header bytes, one segment, then the identification packet. */
function ogg(identification: Uint8Array): Uint8Array {
  return bytes(
    ...text("OggS"),
    0,
    2, // version, header type "first page"
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0, // granule position
    1,
    2,
    3,
    4, // serial number
    0,
    0,
    0,
    0, // page sequence
    0,
    0,
    0,
    0, // checksum
    1,
    identification.length, // one segment
    ...identification,
  );
}

describe("sniffAudioType (contracts §161.3)", () => {
  it("knows MP4 by the ftyp box, whichever brand a recorder writes", () => {
    expect(sniffAudioType(ftyp("M4A ", "M4A ", "mp42", "isom"))).toBe("audio/mp4");
    expect(sniffAudioType(ftyp("mp42", "isom", "iso5"))).toBe("audio/mp4");
    expect(sniffAudioType(ftyp("isom", "iso6", "mp41"))).toBe("audio/mp4");
    expect(sniffAudioType(ftyp("dash"))).toBe("audio/mp4");
    expect(sniffAudioType(pad(ftyp("iso5", "iso6"), 4096))).toBe("audio/mp4");
    // a real recorder's own first bytes (its compatible brands include vp09, which is nothing to us)
    expect(sniffAudioType(CHROMIUM_MP4_HEAD)).toBe("audio/mp4");
  });

  it("knows WebM by the EBML header and its DocType, Chrome's own bytes included", () => {
    expect(sniffAudioType(CHROME_WEBM_HEAD)).toBe("audio/webm");
    expect(sniffAudioType(pad(CHROME_WEBM_HEAD, 4096))).toBe("audio/webm");
    expect(sniffAudioType(ebml("webm"))).toBe("audio/webm");
  });

  it("knows Ogg by an Opus or Vorbis identification header", () => {
    expect(
      sniffAudioType(ogg(bytes(...text("OpusHead"), 1, 1, 56, 1, 128, 187, 0, 0, 0, 0, 0))),
    ).toBe("audio/ogg");
    expect(sniffAudioType(ogg(bytes(1, ...text("vorbis"), 0, 0, 0, 0, 1, 1, 68, 172, 0, 0)))).toBe(
      "audio/ogg",
    );
  });

  it("refuses what is not a recording: images, PDF, MP3, WAV, HTML, a program, zeros", () => {
    // an image that happens to be ISO-BMFF stays an image
    expect(sniffAudioType(ftyp("heic", "mif1", "heic"))).toBeNull();
    expect(sniffAudioType(ftyp("mif1", "mif1", "msf1"))).toBeNull();
    expect(sniffAudioType(ftyp("avif", "mif1", "miaf"))).toBeNull();
    expect(sniffAudioType(ftyp("isom", "iso2", "heic"))).toBeNull();
    for (const type of IMAGE_TYPES) expect(sniffAudioType(imageBytes(type)), type).toBeNull();
    expect(sniffAudioType(PNG_1X1)).toBeNull();
    expect(sniffAudioType(text("%PDF-1.7\n%%EOF\n"))).toBeNull();
    expect(sniffAudioType(pad(text("ID3\x03\x00")))).toBeNull(); // MP3 with a tag
    expect(sniffAudioType(pad(bytes(0xff, 0xfb, 0x90, 0x00)))).toBeNull(); // MP3 frame
    expect(sniffAudioType(pad(bytes(...text("RIFF"), 0, 0, 0, 0, ...text("WAVE"))))).toBeNull();
    expect(sniffAudioType(text("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(
      sniffAudioType(text('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"/>')),
    ).toBeNull();
    expect(sniffAudioType(pad(bytes(0x4d, 0x5a, 0x90, 0x00)))).toBeNull(); // a Windows program
    expect(sniffAudioType(pad(bytes(0x7f, 0x45, 0x4c, 0x46)))).toBeNull(); // an ELF program
    expect(sniffAudioType(new Uint8Array(64))).toBeNull();
    expect(sniffAudioType(new Uint8Array(0))).toBeNull();
  });

  it("refuses Matroska, an EBML header with no DocType, and one cut off before it", () => {
    expect(sniffAudioType(ebml("matroska"))).toBeNull();
    expect(sniffAudioType(ebml("WEBM"))).toBeNull(); // the DocType is case-sensitive
    expect(sniffAudioType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67))).toBeNull();
    expect(sniffAudioType(CHROME_WEBM_HEAD.subarray(0, 20))).toBeNull(); // cut before DocType
    expect(sniffAudioType(CHROME_WEBM_HEAD.subarray(0, 4))).toBeNull();
    // a size that points past the bytes read is not trusted
    expect(
      sniffAudioType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...text("web"))),
    ).toBeNull();
    // an unknown-size header (all ones) is no header
    expect(
      sniffAudioType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0xff, 0x42, 0x82, 0x84, ...text("webm"))),
    ).toBeNull();
  });

  it("refuses bytes shorter than their signature, and an Ogg stream of something else", () => {
    expect(sniffAudioType(ftyp("mp42").subarray(0, 11))).toBeNull();
    expect(sniffAudioType(text("Ogg"))).toBeNull();
    expect(sniffAudioType(ogg(bytes(...text("Speex   "), 1, 2, 3)))).toBeNull();
    expect(sniffAudioType(ogg(bytes(...text("OpusTags"), 1, 2, 3)))).toBeNull();
    expect(sniffAudioType(ogg(bytes(...text("fishead"), 0, 3)))).toBeNull();
  });

  it("reads a view into a larger buffer from the view's own start, and no further than the header", () => {
    const outer = new Uint8Array(4096);
    outer.set(CHROME_WEBM_HEAD, 100);
    expect(sniffAudioType(outer.subarray(100))).toBe("audio/webm");
    expect(sniffAudioType(outer)).toBeNull();
    // the marker past the sniffed header is not read
    const late = new Uint8Array(4096);
    late.set(text("OggS"), 0);
    late.set(text("OpusHead"), AUDIO_SNIFF_BYTES + 8);
    expect(sniffAudioType(late)).toBeNull();
  });

  it("property: never throws, answers a known type or null, and never takes an image for a recording", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (random) => {
        const type = sniffAudioType(random);
        expect(type === null || (AUDIO_TYPES as readonly string[]).includes(type)).toBe(true);
      }),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...IMAGE_TYPES),
        fc.uint8Array({ maxLength: 100 }),
        (type, tail) => {
          const image = imageBytes(type, 64);
          const body = new Uint8Array(image.length + tail.length);
          body.set(image);
          body.set(tail, image.length);
          expect(sniffAudioType(body)).toBeNull();
        },
      ),
    );
  });
});

describe("voiceNoteType (contracts §161.3)", () => {
  const MP4 = ftyp("M4A ", "M4A ", "mp42");

  it("is the sniffed type when the declared one says audio, whatever the declared parameters", () => {
    expect(voiceNoteType("audio/mp4", MP4)).toBe("audio/mp4");
    expect(voiceNoteType("audio/mp4;codecs=mp4a.40.2", MP4)).toBe("audio/mp4");
    expect(voiceNoteType(" AUDIO/WEBM ; codecs=opus", CHROME_WEBM_HEAD)).toBe("audio/webm");
  });

  it("the bytes win over a wrong declared audio type", () => {
    expect(voiceNoteType("audio/mpeg", MP4)).toBe("audio/mp4");
    expect(voiceNoteType("audio/mp4", CHROME_WEBM_HEAD)).toBe("audio/webm");
    expect(voiceNoteType("audio/x-wav", ogg(bytes(...text("OpusHead"), 1, 1)))).toBe("audio/ogg");
  });

  it("is null for an audio label over bytes that are not a recording", () => {
    expect(voiceNoteType("audio/mp4", text("<html><script>alert(1)</script></html>"))).toBeNull();
    expect(voiceNoteType("audio/webm", bytes(0x4d, 0x5a, 0x90, 0))).toBeNull();
    expect(voiceNoteType("audio/mpeg", pad(text("ID3")))).toBeNull();
    expect(voiceNoteType("audio/mp4", PNG_1X1)).toBeNull();
    expect(voiceNoteType("audio/mp4", new Uint8Array(0))).toBeNull();
  });

  it("is undefined for any other declared type: not this rule", () => {
    for (const declared of [
      "",
      "text/plain",
      "application/pdf",
      "application/octet-stream",
      "video/mp4",
      "image/png",
    ]) {
      expect(voiceNoteType(declared, MP4), declared).toBeUndefined();
    }
  });
});
