// Contracts §83: a marked-up photo is one more `attachment_link` append that names the photo it
// was drawn on in `source_sha`. Only a photo names a source, never itself; every older link
// (no `source_sha`) parses as before.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ulid } from "../src/ids.ts";
import { AttachmentLinkAppendSchema, AttachmentLinkRetractSchema } from "../src/zod/index.ts";

const T0 = 1_750_000_000_000;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const base = {
  id: ulid(T0),
  blob_sha: SHA_B,
  entity: "work_order",
  entity_id: ulid(T0 + 1),
  kind: "photo",
  by: ulid(T0 + 2),
  at: T0,
};

describe("attachment_link.source_sha (contracts §83)", () => {
  it("a marked-up photo names its original; older links parse unchanged", () => {
    expect(AttachmentLinkAppendSchema.parse({ ...base, source_sha: SHA_A }).source_sha).toBe(SHA_A);
    expect(AttachmentLinkAppendSchema.parse(base)).not.toHaveProperty("source_sha");
    expect(AttachmentLinkAppendSchema.safeParse({ ...base, source_sha: null }).success).toBe(true);
    // the retract of a marked-up link carries the same columns
    expect(
      AttachmentLinkRetractSchema.safeParse({ ...base, source_sha: SHA_A, retracts: ulid(T0 + 3) })
        .success,
    ).toBe(true);
  });

  it("refuses a source on a document or other file, its own bytes, or a malformed hash", () => {
    for (const kind of ["document", "other"]) {
      expect(
        AttachmentLinkAppendSchema.safeParse({ ...base, kind, source_sha: SHA_A }).success,
      ).toBe(false);
    }
    // the kind defaults to "other", which names no source either
    const { kind: _kind, ...noKind } = base;
    expect(AttachmentLinkAppendSchema.safeParse({ ...noKind, source_sha: SHA_A }).success).toBe(
      false,
    );
    expect(AttachmentLinkAppendSchema.safeParse({ ...base, source_sha: SHA_B }).success).toBe(
      false,
    );
    expect(AttachmentLinkAppendSchema.safeParse({ ...base, source_sha: "abc" }).success).toBe(
      false,
    );
  });

  it("property: a link parses with a source exactly when it is a photo and the source is another blob", () => {
    const hex = fc.constantFrom(SHA_A, SHA_B, "c".repeat(64));
    fc.assert(
      fc.property(
        hex,
        fc.option(hex, { nil: undefined }),
        fc.constantFrom("photo", "document", "audio", "other"),
        (blob, source, kind) => {
          const parsed = AttachmentLinkAppendSchema.safeParse({
            ...base,
            blob_sha: blob,
            kind,
            ...(source === undefined ? {} : { source_sha: source }),
          });
          const expected = source === undefined || (kind === "photo" && source !== blob);
          expect(parsed.success).toBe(expected);
        },
      ),
    );
  });
});
