// CSV import of people (plan 4.2, contracts §21), the pure part: name, email, role and site
// matched from English or Spanish headers, each row checked, and the writes — for every clean
// row the same `person` create plus `membership` create as "Add person" on the People screen.
// Invites are issued from the people list afterwards, as for one person. Contracts §71: in the
// update mode a row whose email (any case) is already in the organization updates that person —
// the name and the locale when the file has them and they differ, and the role at the row's site
// when the role cell is filled (a membership create or update); the email is the key and never
// changes.

import { parsePayload, ROLES, type Role } from "@lkup/schema";
import { autoMap, normalizeWord } from "./asset-import.ts";
import { codeKey } from "./asset-qr.ts";
import { fold, type SiteRow } from "./asset-tree.ts";
import { isBlankRow } from "./csv.ts";
import type { FieldChange, ImportMode, RowAction } from "./import-upsert.ts";

export const PEOPLE_IMPORT_FIELDS = ["name", "email", "role", "site", "locale"] as const;
export type PeopleImportField = (typeof PEOPLE_IMPORT_FIELDS)[number];
export type PeopleMapping = Array<PeopleImportField | null>;

const HEADERS: Record<PeopleImportField, readonly string[]> = {
  name: ["name", "nombre", "full name", "nombre completo", "person", "persona"],
  email: ["email", "e mail", "mail", "correo", "correo electronico"],
  role: ["role", "rol"],
  site: ["site", "planta", "sitio", "plant"],
  locale: ["locale", "language", "idioma", "lengua", "lang"],
};

export function autoMapPeopleColumns(header: readonly string[]): PeopleMapping {
  return autoMap(header, HEADERS);
}

const ROLE_WORDS: Record<string, Role> = {
  operator: "operator",
  operador: "operator",
  operadora: "operator",
  technician: "technician",
  tech: "technician",
  tecnico: "technician",
  tecnica: "technician",
  manager: "manager",
  gerente: "manager",
  admin: "admin",
  administrator: "admin",
  administrador: "admin",
  administradora: "admin",
};

export type PersonRowProblem =
  | { kind: "name_missing" }
  | { kind: "too_long"; field: "name" }
  | { kind: "invalid_email"; value: string }
  | { kind: "duplicate_email"; email: string; rows: number[] }
  | { kind: "email_exists"; email: string }
  | { kind: "unknown_value"; field: "role" | "site"; value: string }
  /** A locale that is not a BCP 47 tag such as `es` or `en-US`. */
  | { kind: "invalid_locale"; value: string }
  /** Contracts §71.1: the update mode and a removed person with the email. */
  | { kind: "deleted_exists"; email: string }
  /** Contracts §71.2: the matrix refuses the write. */
  | { kind: "not_allowed"; site: string };

/**
 * What the plan says about a row without making it a problem (the row still imports). `own_role`
 * (review2 N6): the row is the importing administrator's own and would change their own role —
 * a role is never changed from one's own row (the server refuses to lower it).
 */
export type PersonRowNote = { kind: "own_role" };

export interface PlannedPersonRow {
  row: number;
  values: {
    name: string;
    email: string | null;
    role: Role;
    site_id: string | null;
    /** Contracts §71.2; null = no locale cell. */
    locale?: string | null;
  };
  problems: PersonRowProblem[];
  /** Left out when empty. */
  notes?: PersonRowNote[];
  /** Contracts §71.3: New / Update / Unchanged / Problem. */
  action: RowAction;
  /** The fields an update changes (old → new as text); empty otherwise. */
  changes: FieldChange<"name" | "locale" | "role">[];
}

/** A person of the organization as the update mode compares with. */
export interface ExistingPerson {
  id: string;
  email: string | null;
  name: string;
  locale: string | null;
  /** Removed from the organization (soft-deleted). */
  deleted: boolean;
}

/** An existing person the file updates (contracts §71.2). */
export interface PersonUpdate {
  row: number;
  person_id: string;
  /** The changed person fields. */
  patch: { name?: string; locale?: string };
  /**
   * The role at the row's site: an update of the live membership (`id`) or a create. `clearCustom`
   * (contracts §118.10): the membership held a custom role, which a different built-in role replaces —
   * the update writes `custom_role_id: null` with the role.
   */
  membership?: { id?: string; site_id: string; role: Role; clearCustom?: true };
}

export interface PeopleImportContext {
  /** The importing person: their own row never changes their own role (review2 N6). */
  selfId?: string | null;
  sites: readonly SiteRow[];
  defaultSiteId: string;
  /** Emails of every person already in the organization (removed people included). */
  emails: readonly string[];
  /** The role of a row whose role cell is empty. */
  defaultRole: Role;
  /** Contracts §71.1: what a row whose email is in the organization does; absent = `report`. */
  mode?: ImportMode;
  /** Every person of the organization, removed ones included (the update mode's key). */
  people?: readonly ExistingPerson[];
  /** Live memberships (the role at a site). */
  memberships?: readonly {
    id: string;
    person_id: string;
    site_id: string;
    role: Role;
    /** Contracts §118.1: the custom role it holds, if any. */
    custom_role_id?: string | null;
  }[];
  /** The permission matrix for a write (`canWrite` with the person's actor); absent = allowed. */
  mayWrite?: (
    entity: "person" | "membership",
    action: "create" | "update",
    row: Readonly<Record<string, unknown>>,
    patch?: Record<string, unknown>,
  ) => boolean;
}

export interface PeopleImportPlan {
  rows: PlannedPersonRow[];
  /** The clean new rows, in file order. */
  people: Array<{
    row: number;
    name: string;
    email: string | null;
    role: Role;
    site_id: string;
    locale?: string;
  }>;
  /** The update mode: existing people that change, in file order. */
  updates: PersonUpdate[];
}

const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

function emailOk(email: string): boolean {
  return parsePayload("person", "update", { email, updated_at: 0 }).ok;
}

export function planPeopleImport(
  rows: readonly (readonly string[])[],
  mapping: PeopleMapping,
  ctx: PeopleImportContext,
): PeopleImportPlan {
  const planned: PlannedPersonRow[] = [];
  const roleGiven = new Set<PlannedPersonRow>();
  rows.forEach((raw, index) => {
    if (index === 0 || isBlankRow(raw)) return;
    const get = (field: PeopleImportField): string => {
      const i = mapping.indexOf(field);
      return i < 0 ? "" : (raw[i] ?? "").trim();
    };
    const problems: PersonRowProblem[] = [];
    const name = get("name");
    if (name === "") problems.push({ kind: "name_missing" });
    else if (name.length > 200) problems.push({ kind: "too_long", field: "name" });
    const emailRaw = get("email");
    if (emailRaw !== "" && !emailOk(emailRaw)) {
      problems.push({ kind: "invalid_email", value: emailRaw });
    }
    const roleRaw = get("role");
    let role: Role = ctx.defaultRole;
    if (roleRaw !== "") {
      const w = normalizeWord(roleRaw);
      const found = ROLES.find((r) => r === w) ?? ROLE_WORDS[w];
      if (found) role = found;
      else problems.push({ kind: "unknown_value", field: "role", value: roleRaw });
    }
    const localeRaw = get("locale");
    if (localeRaw !== "" && (localeRaw.length > 16 || !LOCALE.test(localeRaw))) {
      problems.push({ kind: "invalid_locale", value: localeRaw });
    }
    const siteRaw = get("site");
    let site_id: string | null = ctx.defaultSiteId;
    if (siteRaw !== "") {
      const w = fold(siteRaw);
      site_id =
        ctx.sites.find((s) => fold(s.name.trim()) === w)?.id ??
        ctx.sites.find((s) => s.code && codeKey(s.code) === codeKey(siteRaw))?.id ??
        null;
      if (!site_id) problems.push({ kind: "unknown_value", field: "site", value: siteRaw });
    }
    const values: PlannedPersonRow["values"] = {
      name,
      email: emailRaw === "" ? null : emailRaw,
      role,
      site_id,
    };
    if (localeRaw !== "") values.locale = localeRaw;
    const p: PlannedPersonRow = { row: index + 1, values, problems, action: "new", changes: [] };
    planned.push(p);
    if (roleRaw !== "") roleGiven.add(p);
  });

  const update = ctx.mode === "update";
  const existing = new Set(ctx.emails.map((e) => e.trim().toLowerCase()));
  // The update mode's key: a live person wins over a removed one with the same email.
  const personByEmail = new Map<string, ExistingPerson>();
  for (const person of ctx.people ?? []) {
    const key = person.email?.trim().toLowerCase();
    if (!key) continue;
    const before = personByEmail.get(key);
    if (!before || before.deleted) personByEmail.set(key, person);
  }
  const matched = new Map<PlannedPersonRow, ExistingPerson>();
  const byEmail = new Map<string, PlannedPersonRow[]>();
  for (const p of planned) {
    if (!p.values.email) continue;
    const key = p.values.email.toLowerCase();
    const list = byEmail.get(key) ?? [];
    list.push(p);
    byEmail.set(key, list);
  }
  for (const [key, list] of byEmail) {
    if (list.length > 1) {
      const numbers = list.map((p) => p.row);
      for (const p of list) {
        p.problems.push({ kind: "duplicate_email", email: p.values.email ?? "", rows: numbers });
      }
    }
    if (!existing.has(key) && !personByEmail.has(key)) continue;
    const person = personByEmail.get(key);
    for (const p of list) {
      const email = p.values.email ?? "";
      if (!update || !person) p.problems.push({ kind: "email_exists", email });
      else if (person.deleted) p.problems.push({ kind: "deleted_exists", email });
      else matched.set(p, person);
    }
  }

  const siteName = (id: string) => ctx.sites.find((s) => s.id === id)?.name ?? "";
  const people: PeopleImportPlan["people"] = [];
  const updates: PersonUpdate[] = [];
  for (const p of planned) {
    const site = p.values.site_id;
    if (p.problems.length > 0 || !site) {
      p.action = "problem";
      continue;
    }
    const person = matched.get(p);
    if (!person) {
      p.action = "new";
      const entry: PeopleImportPlan["people"][number] = {
        row: p.row,
        name: p.values.name,
        email: p.values.email,
        role: p.values.role,
        site_id: site,
      };
      if (p.values.locale) entry.locale = p.values.locale;
      people.push(entry);
      continue;
    }
    const changes: PlannedPersonRow["changes"] = [];
    const patch: PersonUpdate["patch"] = {};
    if (p.values.name !== "" && p.values.name !== person.name) {
      patch.name = p.values.name;
      changes.push({ field: "name", from: person.name, to: p.values.name });
    }
    const locale = p.values.locale;
    if (locale && locale.toLowerCase() !== (person.locale ?? "").toLowerCase()) {
      patch.locale = locale;
      changes.push({ field: "locale", from: person.locale ?? "", to: locale });
    }
    const u: PersonUpdate = { row: p.row, person_id: person.id, patch };
    if (roleGiven.has(p)) {
      const membership = ctx.memberships?.find(
        (m) => m.person_id === person.id && m.site_id === site,
      );
      if (person.id === ctx.selfId) {
        // The importer's own row (review2 N6): a role is never changed from it. The server refuses
        // to lower one's own role, and the person page locks it; say so, import the rest.
        if (!membership || membership.role !== p.values.role) p.notes = [{ kind: "own_role" }];
      } else if (!membership || membership.role !== p.values.role) {
        // A membership with a custom role keeps it while the file's role is the same; a different
        // role replaces it (the custom role is built on the old one).
        u.membership = membership
          ? {
              id: membership.id,
              site_id: site,
              role: p.values.role,
              ...(membership.custom_role_id ? { clearCustom: true as const } : {}),
            }
          : { site_id: site, role: p.values.role };
        changes.push({ field: "role", from: membership?.role ?? "", to: p.values.role });
      }
    }
    const personRow = { email: person.email, name: person.name, locale: person.locale };
    const allowed =
      !ctx.mayWrite ||
      ((Object.keys(patch).length === 0 ||
        ctx.mayWrite("person", "update", personRow, { ...patch, updated_at: 0 })) &&
        (!u.membership ||
          (u.membership.id
            ? ctx.mayWrite(
                "membership",
                "update",
                { person_id: person.id, site_id: site },
                { role: u.membership.role, updated_at: 0 },
              )
            : ctx.mayWrite("membership", "create", {
                person_id: person.id,
                site_id: site,
                role: u.membership.role,
              }))));
    if (!allowed) {
      p.problems.push({ kind: "not_allowed", site: siteName(site) });
      p.action = "problem";
      continue;
    }
    p.changes = changes;
    if (changes.length === 0) {
      p.action = "unchanged";
      continue;
    }
    p.action = "update";
    updates.push(u);
  }
  return { rows: planned, people, updates };
}

/**
 * The writes for the clean rows: a `person` create, then its `membership` create; in the update
 * mode then per changed person one `person` update and the membership's update or create.
 */
export function peopleWrites(
  plan: PeopleImportPlan,
  newId: () => string,
): Array<{
  entity: "person" | "membership";
  entity_id: string;
  kind: "create" | "update";
  payload: Record<string, unknown>;
}> {
  const out: ReturnType<typeof peopleWrites> = [];
  for (const p of plan.people) {
    const personId = newId();
    const person: Record<string, unknown> = { name: p.name };
    if (p.email) person.email = p.email;
    if (p.locale) person.locale = p.locale;
    out.push({ entity: "person", entity_id: personId, kind: "create", payload: person });
    out.push({
      entity: "membership",
      entity_id: newId(),
      kind: "create",
      payload: { person_id: personId, site_id: p.site_id, role: p.role },
    });
  }
  for (const u of plan.updates ?? []) {
    if (Object.keys(u.patch).length > 0) {
      out.push({
        entity: "person",
        entity_id: u.person_id,
        kind: "update",
        payload: { ...u.patch },
      });
    }
    const m = u.membership;
    if (!m) continue;
    if (m.id) {
      out.push({
        entity: "membership",
        entity_id: m.id,
        kind: "update",
        payload: m.clearCustom ? { role: m.role, custom_role_id: null } : { role: m.role },
      });
    } else {
      out.push({
        entity: "membership",
        entity_id: newId(),
        kind: "create",
        payload: { person_id: u.person_id, site_id: m.site_id, role: m.role },
      });
    }
  }
  return out;
}
