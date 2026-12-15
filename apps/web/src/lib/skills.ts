// Skills and certifications in the app (plan 6.1 П2; contracts §87): the `skill` rows of the
// replica (a deleted skill stays, so old certificates and work orders keep its name), the skills a
// work order or a schedule of a site may name (live, of the whole organization or of that site),
// the name check the authority repeats (`skill_name_taken`), a person's certifications and the one
// that decides each skill (no expiry, else the latest date — the server's reminder reads the same
// rule), and the **warning** on assigning: someone without a valid certification for a required
// skill is named («Ann has no valid Forklift (expired 3 Mar)»). The warning never blocks: no path
// that assigns reads it before writing (an offline assignment must never bounce), and the
// authority has no invariant for it.

import {
  type Actor,
  canRead,
  canWrite,
  isCalendarDate,
  REQUIRED_SKILLS_MAX,
  SKILL_NAME_MAX,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";
import { dateInZone, safeZone } from "./wo-form.ts";

/** Days before `valid_until` a certification shows as «Expires soon» (and the reminder goes). */
export const CERT_SOON_DAYS = 30;

export { REQUIRED_SKILLS_MAX, SKILL_NAME_MAX };

// ----- skills -----

export interface SkillRow {
  id: string;
  /** Null = the whole organization (contracts §68.3). */
  site_id: string | null;
  name: string;
  deleted: boolean;
}

export function toSkillRow(s: EditableState): SkillRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    name: fieldString(s, "name") ?? "",
    deleted: s.fields.deleted_at != null,
  };
}

export interface SkillData {
  /** Every skill the replica holds, deleted ones included, by name. */
  all: SkillRow[];
  /** Live skills, by name. */
  live: SkillRow[];
  byId: ReadonlyMap<string, SkillRow>;
}

function byName(a: SkillRow, b: SkillRow): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function skillData(states: readonly EditableState[]): SkillData {
  const all = states.map(toSkillRow).sort(byName);
  return { all, live: all.filter((s) => !s.deleted), byId: new Map(all.map((s) => [s.id, s])) };
}

/** The skills of the replica (everyone of a site reads them, §87.1). */
export function useSkills(): SkillData {
  const states = useReplica("skill");
  return useMemo(
    () => skillData(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/** Live skills a record of `siteId` may name: org-wide ones and that site's. */
export function skillsInScope(skills: readonly SkillRow[], siteId: string | null): SkillRow[] {
  return skills.filter((s) => !s.deleted && (s.site_id === null || s.site_id === siteId));
}

/** How a name compares (the authority's `skillNameKey`): trimmed, any case. */
export function skillNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type SkillNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's `skill_name_taken`; null when the name may be used. */
export function skillNameProblem(
  name: string,
  skills: readonly SkillRow[],
  siteId: string | null,
  self: string | null,
): SkillNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > SKILL_NAME_MAX) return "too_long";
  const key = skillNameKey(trimmed);
  const clash = skills.some(
    (s) => !s.deleted && s.id !== self && s.site_id === siteId && skillNameKey(s.name) === key,
  );
  return clash ? "taken" : null;
}

/** The scopes where this person may create a skill: null (org-wide) and site ids. */
export function skillScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "skill", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "skill", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person rename or delete that skill? */
export function mayEditSkill(actor: Actor | null, skill: SkillRow): boolean {
  return (
    actor !== null &&
    canWrite(actor, "skill", "update", { id: skill.id, site_id: skill.site_id }, { name: "x" }).ok
  );
}

/** A record's `required_skill_ids` as a clean list (strings, each once, at most 20). */
export function requiredSkillsOf(fields: Readonly<Record<string, unknown>>): string[] {
  const v = fields.required_skill_ids;
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const id of v) if (typeof id === "string" && !out.includes(id)) out.push(id);
  return out.slice(0, REQUIRED_SKILLS_MAX);
}

/** The form's encoding of the list: ids joined by commas (`""` = none). */
export function skillsText(ids: readonly string[]): string {
  return ids.join(",");
}

/** The list from the form's encoding. */
export function skillsFromText(text: string): string[] {
  const out: string[] = [];
  for (const id of text.split(",")) {
    const t = id.trim();
    if (t !== "" && !out.includes(t)) out.push(t);
  }
  return out;
}

// ----- certifications -----

export interface CertRow {
  id: string;
  person_id: string;
  skill_id: string;
  /** `YYYY-MM-DD`, inclusive; null = does not expire. */
  valid_until: string | null;
  note: string | null;
  deleted: boolean;
}

export function toCertRow(s: EditableState): CertRow {
  const until = s.fields.valid_until;
  return {
    id: s.entity_id,
    person_id: fieldString(s, "person_id") ?? "",
    skill_id: fieldString(s, "skill_id") ?? "",
    valid_until: isCalendarDate(until) ? until : null,
    note: fieldString(s, "note"),
    deleted: s.fields.deleted_at != null,
  };
}

/** The live certifications the replica holds (the person's own; a manager's people's, §87.1). */
export function useCertifications(): CertRow[] {
  const states = useLive("person_certification");
  return useMemo(() => states.map(toCertRow), [states]);
}

/**
 * Whether `a` outlasts `b`: no expiry beats any date, a later date beats an earlier one, and on the
 * same date the lower id decides (the server's `decidesSkill` reads the same order).
 */
function outlasts(a: CertRow, b: CertRow): boolean {
  if (a.valid_until === b.valid_until) return a.id < b.id;
  if (a.valid_until === null) return true;
  if (b.valid_until === null) return false;
  return a.valid_until > b.valid_until;
}

/** The certification that decides `personId`'s `skillId`: the live one that lasts longest. */
export function bestCertification(
  certs: readonly CertRow[],
  personId: string,
  skillId: string,
): CertRow | null {
  let best: CertRow | null = null;
  for (const c of certs) {
    if (c.deleted || c.person_id !== personId || c.skill_id !== skillId) continue;
    if (best === null || outlasts(c, best)) best = c;
  }
  return best;
}

export type CertState = "valid" | "expiring" | "expired";

/** Whole calendar days from `from` to `to` (`YYYY-MM-DD`). */
export function daysBetween(from: string, to: string): number {
  const ms = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    return Date.UTC(y ?? 1970, (m ?? 1) - 1, day ?? 1);
  };
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

/** A certification on `today`: valid, expiring within 30 days, or expired (before today). */
export function certState(validUntil: string | null, today: string): CertState {
  if (validUntil === null) return "valid";
  if (validUntil < today) return "expired";
  return daysBetween(today, validUntil) <= CERT_SOON_DAYS ? "expiring" : "valid";
}

/** Today's date (`YYYY-MM-DD`) in `timeZone` (the device's when none). */
export function todayIn(timeZone: string | null | undefined, now = Date.now()): string {
  const zone = timeZone ? safeZone(timeZone) : Intl.DateTimeFormat().resolvedOptions().timeZone;
  return dateInZone(now, zone ?? "UTC");
}

/** A calendar date in the reader's language (`3 Mar 2027`); the text itself when it is not one. */
export function formatCalendarDate(date: string, locale: string): string {
  if (!isCalendarDate(date)) return date;
  const [y, m, d] = date.split("-").map(Number);
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1),
    );
  } catch {
    return date;
  }
}

// ----- the warning on assigning (contracts §87.2) -----

export type SkillWarningReason = "missing" | "expired" | "ends_before_due";

export interface SkillWarning {
  skill_id: string;
  /** The skill's name (a skill the replica does not know: its id). */
  skill: string;
  reason: SkillWarningReason;
  /** The deciding certification's last valid day (`expired`, `ends_before_due`). */
  valid_until: string | null;
}

export interface WarningInput {
  /** The person being assigned; null (unassigned) warns about nothing. */
  personId: string | null;
  /** The record's required skills. */
  required: readonly string[];
  certs: readonly CertRow[];
  skills: ReadonlyMap<string, SkillRow>;
  /** Today in the record's site zone (`YYYY-MM-DD`). */
  today: string;
  /** The due date in the site zone, when the record has one: a certificate must last to it. */
  dueDate: string | null;
}

/**
 * The required skills `personId` has no valid certification for (contracts §87.2), in the order of
 * `required`: none at all (`missing`), the deciding one ended before today (`expired`), or it ends
 * before the due date (`ends_before_due`). A deleted required skill is skipped. Pure; it only
 * describes — every assign path writes the same ops whatever it returns.
 */
export function skillWarnings(input: WarningInput): SkillWarning[] {
  const { personId } = input;
  if (!personId) return [];
  const out: SkillWarning[] = [];
  const seen = new Set<string>();
  for (const skillId of input.required) {
    if (seen.has(skillId)) continue;
    seen.add(skillId);
    const skill = input.skills.get(skillId);
    if (skill?.deleted) continue;
    const name = skill?.name ?? skillId;
    const best = bestCertification(input.certs, personId, skillId);
    if (!best) {
      out.push({ skill_id: skillId, skill: name, reason: "missing", valid_until: null });
      continue;
    }
    if (best.valid_until === null) continue;
    if (best.valid_until < input.today) {
      out.push({
        skill_id: skillId,
        skill: name,
        reason: "expired",
        valid_until: best.valid_until,
      });
    } else if (input.dueDate !== null && best.valid_until < input.dueDate) {
      out.push({
        skill_id: skillId,
        skill: name,
        reason: "ends_before_due",
        valid_until: best.valid_until,
      });
    }
  }
  return out;
}

/** The people's sites from the replica's live memberships (the matrix's `personSites`). */
export function usePersonSites(): (personId: string) => string[] {
  const memberships = useLive("membership");
  return useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of memberships) {
      const p = m.fields.person_id;
      const s = m.fields.site_id;
      if (typeof p !== "string" || typeof s !== "string") continue;
      map.set(p, [...(map.get(p) ?? []), s]);
    }
    return (id: string) => map.get(id) ?? [];
  }, [memberships]);
}

/**
 * Whether this person can know `personId`'s certifications (contracts §87.1: their own, or as a
 * manager or an admin of a site the person belongs to). Someone who cannot is never warned — an
 * empty replica would read as «no certificate» for everyone.
 */
export function mayKnowCertsOf(
  actor: Actor | null,
  personId: string,
  personSites: (id: string) => readonly string[],
): boolean {
  return (
    actor !== null &&
    canRead(actor, "person_certification", { person_id: personId }, { personSites })
  );
}

/** Whether this person may add, change or remove `personId`'s certifications. */
export function mayWriteCertsOf(
  actor: Actor | null,
  personId: string,
  personSites: (id: string) => readonly string[],
): boolean {
  return (
    actor !== null &&
    canWrite(actor, "person_certification", "create", { person_id: personId }, undefined, {
      personSites,
    }).ok
  );
}

export interface WarningData {
  certs: readonly CertRow[];
  skills: ReadonlyMap<string, SkillRow>;
  /** Whether the signed-in person can know this person's certifications. */
  knows: (personId: string) => boolean;
}

/** What the warnings read, from the replica (one hook for a page that warns on many rows). */
export function useWarningData(): WarningData {
  const certs = useCertifications();
  const skills = useSkills();
  const actor = useActor();
  const personSites = usePersonSites();
  return useMemo(
    () => ({
      certs,
      skills: skills.byId,
      knows: (personId: string) => mayKnowCertsOf(actor, personId, personSites),
    }),
    [certs, skills, actor, personSites],
  );
}

/**
 * The warnings of assigning `personId` to a record that requires `required`, in the zone of its
 * site and with its due instant; nothing when the signed-in person cannot know the certificates.
 */
export function warningsFor(
  data: WarningData,
  personId: string | null,
  required: readonly string[],
  zone: string | null,
  dueAt: number | null,
  now = Date.now(),
): SkillWarning[] {
  if (!personId || required.length === 0 || !data.knows(personId)) return [];
  const z = safeZone(zone);
  return skillWarnings({
    personId,
    required,
    certs: data.certs,
    skills: data.skills,
    today: todayIn(z, now),
    dueDate: dueAt !== null && Number.isFinite(dueAt) ? dateInZone(dueAt, z) : null,
  });
}

/** One row of a bulk Assignee change that needs a skill the new person has no valid certificate for. */
export interface RowWarnings {
  id: string;
  warnings: SkillWarning[];
}

/**
 * The warnings of a bulk Assignee change (contracts §79.2, §87.2): for each row the plan changes,
 * what assigning `personId` lacks, in the row's site zone with its due instant. Read beside the
 * plan, never by it: `planBulk` changes and skips the same rows whatever this returns.
 */
export function bulkSkillWarnings(
  rows: ReadonlyArray<{ id: string; fields: Readonly<Record<string, unknown>>; zone: string }>,
  changed: ReadonlySet<string>,
  personId: string | null,
  data: WarningData,
  now = Date.now(),
): RowWarnings[] {
  if (!personId) return [];
  const out: RowWarnings[] = [];
  for (const row of rows) {
    if (!changed.has(row.id)) continue;
    const due = typeof row.fields.due_at === "number" ? row.fields.due_at : null;
    const warnings = warningsFor(data, personId, requiredSkillsOf(row.fields), row.zone, due, now);
    if (warnings.length > 0) out.push({ id: row.id, warnings });
  }
  return out;
}
