// «My machines today» (contracts §172.4): the Home of an operator who is a member of a Washdown crew
// lists the machines the crew washes — the machines of the crew's site (an org-wide crew: every site this
// phone holds) that are live, not retired and have a usable washdown checklist — each with its state
// today: «Not washed», or «Washed 05:40 · Wes» (the newest live `washdown` comment, in the machine's
// site day), with «· 1 left» while the machine's newest run still has a No whose remark is `new`
// (`washdownLeftOf`, §172.1 e) and a chip **Check due** while the machine's own check has an unanswered
// `washdown_done` moment (§171's reader). Not washed first, then something left, then washed, each by
// name. Pure, no React: the Home, the tests and nothing else read here. Offline-first: it reads the
// replica only.

import { dateInZone } from "@lkup/schema/report-data";
import type { EditableState, EntityState } from "@lkup/sync";
import { liveWashdowns, machineDue } from "./check-due.ts";
import type { DowntimeEvent } from "./downtime.ts";
import { machineCheckOf, machineWashdownOf, washdownLeftOf } from "./inspections.ts";
import { crewsCoverSite, type TeamRow } from "./teams.ts";

/** Who washed a machine and when: the newest live `washdown` comment of today. */
export interface WashedAt {
  at: number;
  /** The washer's person id and the name the comment carries (an operator reads no colleague's row). */
  by: string | null;
  byName: string | null;
}

export interface MachineToday {
  assetId: string;
  siteId: string;
  name: string;
  /** The machine's site zone: «today» and the clock of «Washed 05:40» are read there. */
  zone: string;
  /** The newest live washdown of the machine when it is today's, else null (= «Not washed»). */
  washed: WashedAt | null;
  /** The Nos of the newest run still open (§172.1 e); 0 = nothing left. */
  left: number;
  /** The machine's check has an unanswered moment after a washdown. */
  checkDue: boolean;
}

export interface MachinesTodayInput {
  /** The live Washdown crews the person is a member of. */
  crews: readonly TeamRow[];
  /** The live machines of the replica. */
  assets: readonly EditableState[];
  procedures: readonly EditableState[];
  shifts: readonly EditableState[];
  stops: readonly DowntimeEvent[];
  /** The replica's whole comment table and whole inspection table (retract rows included). */
  comments: readonly EntityState[];
  inspections: readonly EntityState[];
  /** The live requests (the remarks a No made). */
  requests: readonly EditableState[];
  now: number;
  /** A site's IANA zone. */
  zoneOf(siteId: string): string;
}

export interface MachinesToday {
  /** Not washed first, then something left, then washed, each by name. */
  rows: MachineToday[];
  /** How many of the rows were washed today — the heading's «{washed} of {total} washed». */
  washed: number;
  total: number;
}

/** 0 = not washed, 1 = washed with something left, 2 = washed and nothing left. */
function rankOf(row: MachineToday): number {
  return row.washed === null ? 0 : row.left > 0 ? 1 : 2;
}

function fieldText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The machines the person's crews wash and each one's state today, from the replica. Pure. */
export function machinesToday(input: MachinesTodayInput): MachinesToday {
  const { now, zoneOf } = input;
  if (input.crews.length === 0) return { rows: [], washed: 0, total: 0 };

  // The machines: live, not retired, of a crew's site, with a usable washdown checklist.
  const machines: Array<{ asset: EditableState; siteId: string }> = [];
  for (const asset of input.assets) {
    const siteId = fieldText(asset.fields.site_id);
    if (siteId === null || asset.fields.deleted_at != null) continue;
    if (asset.fields.status === "retired") continue;
    if (!crewsCoverSite(input.crews, siteId)) continue;
    if (machineWashdownOf(asset, siteId, input.procedures) === null) continue;
    machines.push({ asset, siteId });
  }
  if (machines.length === 0) return { rows: [], washed: 0, total: 0 };
  const ids = new Set(machines.map((m) => m.asset.entity_id));

  // The rows are grouped once, so a plant of 60 machines costs one pass over the replica's comments
  // and inspections, not sixty. A retract row is a full copy of its target, so it carries the same
  // `asset_id` and `kind` and lands in the same group.
  const washdownRows = input.comments.filter(
    (s) => s.cls === "row" && s.fields.kind === "washdown" && s.fields.entity === "asset",
  );
  const newest = new Map<string, { at: number; by: string | null; byName: string | null }>();
  for (const row of liveWashdowns(washdownRows, (id) => ids.has(id))) {
    const id = String(row.fields.entity_id);
    // oldest first: the last one wins
    newest.set(id, {
      at: Number(row.fields.at),
      by: fieldText(row.fields.by) ?? row.actor_id,
      byName: fieldText(row.fields.by_name),
    });
  }
  const inspectionsOf = new Map<string, EntityState[]>();
  for (const s of input.inspections) {
    const id = s.fields.asset_id;
    if (typeof id !== "string" || !ids.has(id)) continue;
    const list = inspectionsOf.get(id);
    if (list) list.push(s);
    else inspectionsOf.set(id, [s]);
  }

  const rows: MachineToday[] = machines.map(({ asset, siteId }) => {
    const assetId = asset.entity_id;
    const zone = zoneOf(siteId);
    const last = newest.get(assetId);
    const washed =
      last !== undefined && dateInZone(last.at, zone) === dateInZone(now, zone) ? last : null;
    const mine = inspectionsOf.get(assetId) ?? [];
    // The machine's own check asks at a moment after a washdown: «Check due» while it is unanswered.
    // Only a machine whose check has moments is asked (the reader scans the machine's rows).
    const when = machineCheckOf(asset, siteId, input.procedures)?.when ?? null;
    const checkDue =
      when?.moments.includes("washdown_done") === true &&
      machineDue({
        asset,
        assetId,
        siteId,
        zone,
        procedures: input.procedures,
        shifts: input.shifts,
        stops: input.stops,
        comments: washdownRows,
        inspections: mine,
        now,
      }).due?.kinds.includes("washdown_done") === true;
    return {
      assetId,
      siteId,
      name: fieldText(asset.fields.name) ?? assetId,
      zone,
      washed,
      left: washdownLeftOf(mine, input.requests, assetId).length,
      checkDue,
    };
  });
  rows.sort(
    (a, b) =>
      rankOf(a) - rankOf(b) || a.name.localeCompare(b.name) || a.assetId.localeCompare(b.assetId),
  );
  return { rows, washed: rows.filter((r) => r.washed !== null).length, total: rows.length };
}
