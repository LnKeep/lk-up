// Contracts §147: `downtime_event.source` — the mark of a stop a LineKeeper On device recorded. The
// matrix refuses every client write that names the column (the bridge's ops are the server's own and
// never reach it): a create, an update, whatever the role, the site or the value, and naming it
// changes no other verdict. The readers: `downtimeSourceOf`, `downtimeFromFields`, and the payload
// schemas (the server's own op validates; an unknown code does not).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canWrite, DOWNTIME_SOURCE_REFUSED, type Row } from "../src/permissions.ts";
import { downtimeFromFields } from "../src/report-data/rows.ts";
import { DOWNTIME_SOURCES, type DowntimeSource, downtimeSourceOf } from "../src/tables/downtime.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { parsePayload } from "../src/zod/index.ts";
import { actor, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const P = { updated_at: T0 + 1 };

describe("the source of a stop in the matrix (contracts §147.2)", () => {
  it("fixtures: no role may name it on a create or an update; the same writes without it stand", () => {
    for (const role of ROLES) {
      const a = actor(role);
      // a viewer writes nothing at all: its own refusal comes first; the others meet the guard
      const guard = role === "viewer" ? "viewer may not" : DOWNTIME_SOURCE_REFUSED;
      for (const source of ["device", null, "manual"]) {
        const create = canWrite(a, "downtime_event", "create", { ...ROWS.downMine, source });
        expect(create.ok, `${role} creates with source ${String(source)}`).toBe(false);
        const update = canWrite(a, "downtime_event", "update", ROWS.downMine, { ...P, source });
        expect(update.ok, `${role} updates source to ${String(source)}`).toBe(false);
        for (const verdict of [create, update]) {
          if (!verdict.ok) expect(verdict.reason).toContain(guard);
        }
      }
    }
    // the rest of the matrix is as it was
    expect(canWrite(actor("technician"), "downtime_event", "create", ROWS.downMine).ok).toBe(true);
    expect(
      canWrite(actor("technician"), "downtime_event", "update", ROWS.downMine, {
        ...P,
        ended_at: T0 + 60_000,
      }).ok,
    ).toBe(true);
  });

  it("a stop the bridge made is edited as any stop; nobody changes or clears the mark", () => {
    const fromDevice = { ...ROWS.downAnon, reported_by: null, source: "device" } satisfies Row;
    const edit = { ...P, ended_at: T0 + 60_000, note: "Belt off" };
    expect(canWrite(actor("technician"), "downtime_event", "update", fromDevice, edit).ok).toBe(
      true,
    );
    expect(canWrite(actor("manager"), "downtime_event", "delete", fromDevice).ok).toBe(true);
    // an operator ends it and says what happened (contracts §173), and changes nothing else
    expect(canWrite(actor("operator"), "downtime_event", "update", fromDevice, edit).ok).toBe(true);
    expect(
      canWrite(actor("operator"), "downtime_event", "update", fromDevice, {
        ...P,
        reason: "planned",
      }).ok,
    ).toBe(false);
    expect(canWrite(actor("operator"), "downtime_event", "delete", fromDevice).ok).toBe(false);
    for (const source of [null, "device"]) {
      expect(
        canWrite(actor("operator"), "downtime_event", "update", fromDevice, { ...edit, source }),
      ).toEqual({ ok: false, reason: DOWNTIME_SOURCE_REFUSED });
    }
    for (const role of ["technician", "manager", "admin"] as const) {
      for (const source of [null, "device"]) {
        expect(
          canWrite(actor(role), "downtime_event", "update", fromDevice, { ...P, source }),
        ).toEqual({ ok: false, reason: DOWNTIME_SOURCE_REFUSED });
      }
    }
  });

  it("property: naming `source` always refuses; where the write stood, the refusal is the guard's", () => {
    const arbActor = fc
      .record({
        role: fc.constantFrom(...ROLES),
        other: fc.option(fc.constantFrom(...ROLES), { nil: undefined }),
      })
      .map(({ role, other }) => {
        const roles: Record<string, Role> = { [IDS.siteA]: role };
        if (other) roles[IDS.siteB] = other;
        return siteActor(IDS[role], roles);
      });
    const arbRow = fc.constantFrom(
      ROWS.downMine,
      ROWS.downTheirs,
      ROWS.downAnon,
      ROWS.downSiteB,
    ) as fc.Arbitrary<Row>;
    const arbPatch = fc.record(
      {
        ended_at: fc.constant(T0 + 60_000),
        note: fc.constant("Belt off"),
        reason: fc.constantFrom("planned", "breakdown", "unspecified"),
        work_order_id: fc.constant(IDS.woMine),
      },
      { requiredKeys: [] },
    );
    const arbSource = fc.constantFrom<DowntimeSource | null | string>("device", null, "other");
    fc.assert(
      fc.property(
        arbActor,
        arbRow,
        arbPatch,
        arbSource,
        fc.constantFrom("create", "update"),
        (a, row, patch, source, action) => {
          const plain =
            action === "create"
              ? canWrite(a, "downtime_event", "create", row)
              : canWrite(a, "downtime_event", "update", row, { ...P, ...patch });
          const named =
            action === "create"
              ? canWrite(a, "downtime_event", "create", { ...row, source })
              : canWrite(a, "downtime_event", "update", row, { ...P, ...patch, source });
          expect(named.ok).toBe(false);
          // the guard is the only thing `source` changed: a write the matrix allowed is refused by it
          // alone, and one it refused anyway keeps its own reason
          if (plain.ok) expect(named).toEqual({ ok: false, reason: DOWNTIME_SOURCE_REFUSED });
          else if (!named.ok)
            expect([plain.reason, DOWNTIME_SOURCE_REFUSED]).toContain(named.reason);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("the readers of a stop's source (contracts §147.1)", () => {
  it("downtimeSourceOf reads a known code, anything else as null", () => {
    expect(DOWNTIME_SOURCES).toEqual(["device"]);
    expect(downtimeSourceOf("device")).toBe("device");
    for (const v of [null, undefined, "", "manual", "Device", 1, {}, ["device"]]) {
      expect(downtimeSourceOf(v)).toBeNull();
    }
    const fields = { site_id: IDS.siteA, asset_id: IDS.assetA, started_at: T0 };
    expect(downtimeFromFields("S1", { ...fields, source: "device" }).source).toBe("device");
    expect(downtimeFromFields("S1", fields).source).toBeNull();
    expect(
      downtimeFromFields("S1", { ...fields, source: "from a newer server" }).source,
    ).toBeNull();
  });

  it("the payload schemas accept the code for the server's own op and refuse any other", () => {
    const base = {
      id: IDS.downMine,
      site_id: IDS.siteA,
      asset_id: IDS.assetA,
      started_at: T0,
      created_at: T0,
      updated_at: T0,
    };
    const ok = parsePayload("downtime_event", "create", { ...base, source: "device" });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    expect(parsePayload("downtime_event", "create", { ...base, source: null }).ok).toBe(true);
    expect(parsePayload("downtime_event", "create", base).ok).toBe(true);
    expect(parsePayload("downtime_event", "create", { ...base, source: "phone" }).ok).toBe(false);
    expect(parsePayload("downtime_event", "update", { updated_at: T0, source: "device" }).ok).toBe(
      true,
    );
  });
});
