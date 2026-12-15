// Contracts §161: a voice note is an `attachment_link` of kind `audio`. The kind column has no CHECK
// (no migration) and only the Zod enum knows it; the matrix gives it exactly what it gives a photo
// on the same record — whoever may add a photo adds a voice note, a viewer neither.

import { describe, expect, it } from "vitest";
import { canWrite, type Row } from "../src/permissions.ts";
import { ATTACHMENT_KINDS } from "../src/tables/blobs.ts";
import { ROLES } from "../src/tables/people.ts";
import { AttachmentLinkAppendSchema } from "../src/zod/index.ts";
import { actor, CTX, IDS, ROWS, T0 } from "./helpers.ts";

const base = {
  id: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
  by: IDS.technician,
  at: T0,
  blob_sha: "a".repeat(64),
  entity: "work_order",
  entity_id: IDS.woMine,
};

/** The three records that carry the Record button, with their rows for the parent lookup. */
const PLACES: Array<{ entity: string; entity_id: string }> = [
  { entity: "work_order", entity_id: IDS.woMine },
  { entity: "request", entity_id: IDS.reqMine },
  { entity: "asset", entity_id: IDS.assetA },
];

const link = (place: { entity: string; entity_id: string }, kind: string): Row => ({
  ...ROWS.attachmentOnMine,
  ...place,
  kind,
});

describe("the audio attachment kind (contracts §161.1)", () => {
  it("is one of the kinds, and an unknown one still fails", () => {
    expect(ATTACHMENT_KINDS).toEqual(["photo", "document", "audio", "other"]);
    expect(AttachmentLinkAppendSchema.safeParse({ ...base, kind: "audio" }).success).toBe(true);
    expect(AttachmentLinkAppendSchema.safeParse({ ...base, kind: "video" }).success).toBe(false);
  });

  it("names no source: only a photo can be a marked-up copy", () => {
    const withSource = { ...base, kind: "audio", source_sha: "b".repeat(64) };
    expect(AttachmentLinkAppendSchema.safeParse(withSource).success).toBe(false);
  });

  it("who may add one: exactly who may add a photo to the same record; a viewer neither", () => {
    for (const place of PLACES) {
      for (const role of ROLES) {
        const a = actor(role);
        const photo = canWrite(
          a,
          "attachment_link",
          "append",
          link(place, "photo"),
          undefined,
          CTX,
        );
        const audio = canWrite(
          a,
          "attachment_link",
          "append",
          link(place, "audio"),
          undefined,
          CTX,
        );
        expect(audio.ok, `${role} on ${place.entity}`).toBe(photo.ok);
      }
      expect(
        canWrite(actor("viewer"), "attachment_link", "append", link(place, "audio"), undefined, CTX)
          .ok,
        `viewer on ${place.entity}`,
      ).toBe(false);
      expect(
        canWrite(
          actor("technician"),
          "attachment_link",
          "append",
          link(place, "audio"),
          undefined,
          CTX,
        ).ok,
        `technician on ${place.entity}`,
      ).toBe(true);
    }
  });

  it("a person of another site adds none", () => {
    const stranger = actor("technician", [IDS.siteB]);
    for (const place of PLACES) {
      expect(
        canWrite(stranger, "attachment_link", "append", link(place, "audio"), undefined, CTX).ok,
        place.entity,
      ).toBe(false);
    }
  });
});
