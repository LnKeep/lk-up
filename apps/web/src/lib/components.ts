// Component instances and installation records as pure functions over the replica (plan 4.3
// item 5, 4.4; contracts §37): the rows read from the states, what is installed in a position,
// the batch of ops a Replace / Install / Remove writes in the contract's order, the history of a
// position and of a component, the search and the serial check the forms run before the write.

import {
  type Actor,
  COMPONENT_NOTE_MAX,
  COMPONENT_STATUSES,
  type ComponentStatus,
  canWrite,
  INSTALLATION_ACTIONS,
  type InstallationAction,
  roleAt,
  roleAtLeast,
} from "@lkup/schema";
import type { AppendRow, EditableState, EntityState, LocalWrite } from "@lkup/sync";
import { fold } from "./asset-tree.ts";

export interface ComponentRow {
  id: string;
  site_id: string;
  serial: string;
  name: string;
  part_id: string | null;
  manufacturer: string | null;
  model: string | null;
  status: ComponentStatus;
  /** The position it sits in now; null unless installed. */
  position_id: string | null;
  installed_at: number | null;
  note: string | null;
  deleted: boolean;
}

export interface InstallationRow {
  id: string;
  site_id: string;
  instance_id: string;
  position_id: string;
  action: InstallationAction;
  work_order_id: string | null;
  note: string | null;
  by: string;
  at: number;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isComponentStatus(value: unknown): value is ComponentStatus {
  return typeof value === "string" && (COMPONENT_STATUSES as readonly string[]).includes(value);
}

export function isInstallationAction(value: unknown): value is InstallationAction {
  return typeof value === "string" && (INSTALLATION_ACTIONS as readonly string[]).includes(value);
}

/**
 * A component from a replica state. The replica keeps what the ops carried (no column defaults):
 * a missing status reads as `spare`.
 */
export function componentFromState(state: EditableState): ComponentRow {
  const f = state.fields;
  return {
    id: state.entity_id,
    site_id: text(f.site_id) ?? "",
    serial: text(f.serial) ?? "",
    name: text(f.name) ?? "",
    part_id: text(f.part_id),
    manufacturer: text(f.manufacturer),
    model: text(f.model),
    status: isComponentStatus(f.status) ? f.status : "spare",
    position_id: text(f.position_id),
    installed_at: time(f.installed_at),
    note: text(f.note),
    deleted: f.deleted_at != null,
  };
}

/** Every component in a list of states, soft-deleted ones marked. */
export function componentsOf(states: Iterable<EntityState>): ComponentRow[] {
  const out: ComponentRow[] = [];
  for (const s of states) if (s.cls === "editable") out.push(componentFromState(s));
  return out;
}

/** The live installation records in a list of states (retracted ones left out). */
export function installationsOf(states: Iterable<EntityState>): InstallationRow[] {
  const out: InstallationRow[] = [];
  for (const s of states) {
    if (s.cls !== "row" || s.retracted_by !== null) continue;
    const row = installationFromRow(s);
    if (row) out.push(row);
  }
  return out;
}

export function installationFromRow(row: AppendRow): InstallationRow | null {
  const f = row.fields;
  const instance = text(f.instance_id);
  const position = text(f.position_id);
  const at = time(f.at);
  if (!instance || !position || at === null || !isInstallationAction(f.action)) return null;
  return {
    id: row.entity_id,
    site_id: text(f.site_id) ?? "",
    instance_id: instance,
    position_id: position,
    action: f.action,
    work_order_id: text(f.work_order_id),
    note: text(f.note),
    by: text(f.by) ?? row.actor_id,
    at,
  };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Serials in natural order (`M-2` before `M-10`), then names; stable by id. */
export function compareComponents(a: ComponentRow, b: ComponentRow): number {
  return (
    collator.compare(a.serial, b.serial) ||
    collator.compare(a.name, b.name) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Live components (not soft-deleted), sorted. */
export function liveComponents(components: readonly ComponentRow[]): ComponentRow[] {
  return components.filter((c) => !c.deleted).sort(compareComponents);
}

/**
 * What is installed in a position now: the live installed instances that name it, the most
 * recent installation first. The authority keeps it to one; a phone with two pending offline
 * installs sees both until the server answers.
 */
export function installedIn(
  components: readonly ComponentRow[],
  positionId: string,
): ComponentRow[] {
  return components
    .filter((c) => !c.deleted && c.status === "installed" && c.position_id === positionId)
    .sort((a, b) => (b.installed_at ?? 0) - (a.installed_at ?? 0) || compareComponents(a, b));
}

/**
 * The live spares of a site, by serial: what Replace and Install offer to pick. A unit at repair is
 * not one (contracts §164.2): it comes back through «Back in stock» first.
 */
export function sparesOf(components: readonly ComponentRow[], siteId: string): ComponentRow[] {
  return liveComponents(components).filter((c) => c.site_id === siteId && c.status === "spare");
}

/** What two serials compare as: trimmed, any case. */
export function serialKey(serial: string): string {
  return serial.trim().toUpperCase();
}

/**
 * The live component of the site that already holds `serial` (any case), other than `excludeId`;
 * the forms check it before the write so `duplicate_serial` only shows for a write that raced
 * offline.
 */
export function serialTaken(
  components: readonly ComponentRow[],
  siteId: string,
  serial: string,
  excludeId: string | null = null,
): ComponentRow | undefined {
  const key = serialKey(serial);
  if (key === "") return undefined;
  return components.find(
    (c) => !c.deleted && c.id !== excludeId && c.site_id === siteId && serialKey(c.serial) === key,
  );
}

/** Components whose serial or name contains every word of `query`, sorted. */
export function searchComponents(
  components: readonly ComponentRow[],
  query: string,
): ComponentRow[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const live = liveComponents(components);
  if (words.length === 0) return live;
  return live.filter((c) => {
    const hay = fold(`${c.serial} \u0000 ${c.name}`);
    return words.every((w) => hay.includes(w));
  });
}

/** `SN-42 · Motor 2.2 kW`. */
export function componentLabel(c: Pick<ComponentRow, "serial" | "name">): string {
  return c.name ? `${c.serial} · ${c.name}` : c.serial;
}

// ----- the writes -----

/** A component created in place while replacing or installing (contracts §37). */
export interface NewComponentSpec {
  serial: string;
  name: string;
  part_id?: string | null;
  manufacturer?: string | null;
  model?: string | null;
}

export interface ReplacePlanInput {
  /** The position (an asset of `kind: position`). */
  position: { id: string; site_id: string };
  /** The instance installed there now, to be removed; null when the position is empty. */
  remove: ComponentRow | null;
  /**
   * What goes in: a spare of the site (`existing`), or a new component with the id the caller
   * minted (`spec`); null for a plain Remove.
   */
  install:
    | { id: string; existing: true }
    | { id: string; existing: false; spec: NewComponentSpec }
    | null;
  workOrderId: string | null;
  note: string | null;
  now: number;
}

/** Drops null and undefined: a create payload carries only what is set. */
function compact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/**
 * The batch Replace, Install and Remove write, one op each in the contract's order (contracts
 * §37): the removal record of the old instance, the old instance `removed` with no position, a
 * create when the new one is new, the installation record of the new instance, the new instance
 * `installed` in the position with `installed_at`. Written in this order through
 * `useSync().write`, offline too; the authority's `position_occupied` catches only a race.
 */
export function replacePlan(input: ReplacePlanInput): LocalWrite[] {
  const { position, remove, install, workOrderId, note, now } = input;
  const writes: LocalWrite[] = [];
  const record = (instanceId: string, action: InstallationAction): LocalWrite => ({
    entity: "installation_record",
    kind: "append",
    payload: compact({
      site_id: position.site_id,
      instance_id: instanceId,
      position_id: position.id,
      action,
      work_order_id: workOrderId,
      note: note?.trim() || null,
    }),
  });
  if (remove) {
    writes.push(record(remove.id, "removed"));
    writes.push({
      entity: "component_instance",
      entity_id: remove.id,
      kind: "update",
      payload: { status: "removed", position_id: null, installed_at: null },
    });
  }
  if (install) {
    if (!install.existing) {
      const spec = install.spec;
      writes.push({
        entity: "component_instance",
        entity_id: install.id,
        kind: "create",
        payload: compact({
          site_id: position.site_id,
          serial: spec.serial.trim(),
          name: spec.name.trim(),
          part_id: spec.part_id,
          manufacturer: spec.manufacturer?.trim() || null,
          model: spec.model?.trim() || null,
          status: "spare",
        }),
      });
    }
    writes.push(record(install.id, "installed"));
    writes.push({
      entity: "component_instance",
      entity_id: install.id,
      kind: "update",
      payload: { status: "installed", position_id: position.id, installed_at: now },
    });
  }
  return writes;
}

// ----- sent for repair, back in stock (contracts §164) -----

/** The two things the component page does with a unit that is not installed. */
export type RepairAction = "send_for_repair" | "back_in_stock";

/**
 * Which actions a status allows (contracts §164.2). An installed unit allows none: it leaves its
 * position through the position's own Remove first. A unit at repair is not sent twice; a removed
 * one may go either way; «Back in stock» is the only road home with the unit's own serial.
 */
export function repairActionsFor(status: ComponentStatus): RepairAction[] {
  switch (status) {
    case "spare":
      return ["send_for_repair"];
    case "removed":
      return ["send_for_repair", "back_in_stock"];
    case "at_repair":
      return ["back_in_stock"];
    case "installed":
      return [];
  }
}

/** The details a person types when a unit leaves for repair. */
export interface RepairDetails {
  /** The vendor or the shop it went to; required. */
  where: string;
  /** The vendor's return authorization number; optional. */
  rma: string;
  /** `YYYY-MM-DD` when it is expected back; optional. */
  expectedBack: string;
}

export const REPAIR_WHERE_MAX = 200;
export const REPAIR_RMA_MAX = 80;
export const REPAIR_DONE_MAX = 300;

/** The words of a note line, in the language of the person writing it (the note is data). */
export interface RepairWords {
  sent: string;
  rma: string;
  back: string;
  inStock: string;
}

const NOTE_SEPARATOR = " · ";

/** `Sent for repair 2026-10-21 · Acme Drives · RMA 12345 · back by 2026-11-05`. */
export function sentForRepairLine(day: string, d: RepairDetails, words: RepairWords): string {
  const parts = [`${words.sent} ${day}`, d.where.trim()];
  const rma = d.rma.trim();
  if (rma !== "") parts.push(`${words.rma} ${rma}`);
  const expected = d.expectedBack.trim();
  if (expected !== "") parts.push(`${words.back} ${expected}`);
  return parts.join(NOTE_SEPARATOR);
}

/** `Back in stock 2026-10-23 · Rebuilt, new bearings`. */
export function backInStockLine(day: string, done: string, words: RepairWords): string {
  const text = done.trim();
  return text === ""
    ? `${words.inStock} ${day}`
    : `${words.inStock} ${day}${NOTE_SEPARATOR}${text}`;
}

/**
 * The note with `line` as its new first line, the old note under it. When both do not fit the
 * note limit the old note is cut at the end and marked; the new line is never cut (the form
 * limits its fields so it always fits).
 */
export function noteWithFirstLine(
  line: string,
  old: string | null,
  max: number = COMPONENT_NOTE_MAX,
): string {
  const rest = old?.trim() ?? "";
  if (rest === "") return line;
  const joined = `${line}\n${rest}`;
  if (joined.length <= max) return joined;
  const room = max - line.length - 2;
  if (room <= 0) return line;
  return `${line}\n${rest.slice(0, room).trimEnd()}…`;
}

/** Sent for repair: one update, the status and the new first line of the note. */
export function sendForRepairPlan(
  c: Pick<ComponentRow, "id" | "note">,
  line: string,
): LocalWrite[] {
  return [
    {
      entity: "component_instance",
      entity_id: c.id,
      kind: "update",
      payload: { status: "at_repair", note: noteWithFirstLine(line, c.note) },
    },
  ];
}

/** Back in stock: one update, `spare` and the new first line of the note. */
export function backInStockPlan(c: Pick<ComponentRow, "id" | "note">, line: string): LocalWrite[] {
  return [
    {
      entity: "component_instance",
      entity_id: c.id,
      kind: "update",
      payload: { status: "spare", note: noteWithFirstLine(line, c.note) },
    },
  ];
}

// ----- history -----

export interface InstallationHistoryItem {
  record: InstallationRow;
  /** The component the record is about (undefined when it has not reached this device). */
  component: ComponentRow | undefined;
}

function newestFirst(a: InstallationRow, b: InstallationRow): number {
  // A removal and the installation that replaced it share the moment: newest first, so the
  // installation (the later step) stands above the removal it followed.
  if (a.at !== b.at) return b.at - a.at;
  if (a.action !== b.action) return a.action === "installed" ? -1 : 1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** The records of a position, newest first, each with its component. */
export function positionHistory(
  records: readonly InstallationRow[],
  components: readonly ComponentRow[],
  positionId: string,
): InstallationHistoryItem[] {
  const byId = new Map(components.map((c) => [c.id, c]));
  return records
    .filter((r) => r.position_id === positionId)
    .sort(newestFirst)
    .map((record) => ({ record, component: byId.get(record.instance_id) }));
}

/** The records of a component — the positions it has been in — newest first. */
export function componentHistory(
  records: readonly InstallationRow[],
  componentId: string,
): InstallationRow[] {
  return records.filter((r) => r.instance_id === componentId).sort(newestFirst);
}

// ----- rights, as the matrix reads them -----

/** May this person add, install, replace or remove components on the site (technician and up)? */
export function mayWriteComponents(actor: Actor | null, siteId: string): boolean {
  return actor !== null && canWrite(actor, "component_instance", "create", { site_id: siteId }).ok;
}

/** May this person add a component somewhere (technician and up on any of their sites)? */
export function mayAddComponents(actor: Actor | null): boolean {
  return (actor?.site_ids ?? []).some((site) => mayWriteComponents(actor, site));
}

/** Edit of a component's facts is the manager's (contracts §37: "Edit for managers"). */
export function mayEditComponent(actor: Actor | null, c: Pick<ComponentRow, "site_id">): boolean {
  // Contracts §68.2: the manager of the component's site.
  return (
    actor !== null &&
    roleAtLeast(roleAt(actor, c.site_id), "manager") &&
    mayWriteComponents(actor, c.site_id)
  );
}
