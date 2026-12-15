import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.ts";
import {
  autoMapPeopleColumns,
  type PeopleImportContext,
  peopleWrites,
  planPeopleImport,
} from "./people-import.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const SITE_B = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";

const ctx: PeopleImportContext = {
  sites: [
    { id: SITE, name: "Main plant", code: "MP" },
    { id: SITE_B, name: "Planta Norte", code: "PN" },
  ],
  defaultSiteId: SITE,
  emails: ["ann@plant.example"],
  defaultRole: "technician",
};

describe("CSV import of people (contracts §21)", () => {
  it("matches English and Spanish headers", () => {
    expect(autoMapPeopleColumns(["Name", "E-mail", "Role", "Site", "Phone"])).toEqual([
      "name",
      "email",
      "role",
      "site",
      null,
    ]);
    expect(autoMapPeopleColumns(["Nombre", "Correo electrónico", "Rol", "Planta"])).toEqual([
      "name",
      "email",
      "role",
      "site",
    ]);
  });

  it("reads roles and sites in both languages and refuses what it cannot place", () => {
    const text = [
      "nombre;correo;rol;planta",
      "Luis Pérez;luis@plant.example;Técnico;Planta Norte",
      "Marta Ruiz;;operadora;PN",
      "Bob;bob@plant.example;;",
      "Eve;eve@plant.example;owner;",
      ";nobody@plant.example;admin;",
      "Dup One;dup@plant.example;manager;MP",
      "Dup Two;DUP@plant.example;gerente;",
      "Ann again;ann@plant.example;admin;",
      "Bad mail;not-an-email;;",
      "Lost;;;Elsewhere",
      ";;;",
    ].join("\n");
    const { rows } = parseCsv(text);
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), ctx);
    expect(plan.rows.map((r) => [r.row, r.problems.map((p) => p.kind)])).toEqual([
      [2, []],
      [3, []],
      [4, []],
      [5, ["unknown_value"]],
      [6, ["name_missing"]],
      [7, ["duplicate_email"]],
      [8, ["duplicate_email"]],
      [9, ["email_exists"]],
      [10, ["invalid_email"]],
      [11, ["unknown_value"]],
    ]);
    expect(plan.people).toEqual([
      {
        row: 2,
        name: "Luis Pérez",
        email: "luis@plant.example",
        role: "technician",
        site_id: SITE_B,
      },
      { row: 3, name: "Marta Ruiz", email: null, role: "operator", site_id: SITE_B },
      { row: 4, name: "Bob", email: "bob@plant.example", role: "technician", site_id: SITE },
    ]);
    let n = 0;
    const writes = peopleWrites(plan, () => `ID${++n}`);
    expect(writes.map((w) => [w.entity, w.entity_id, w.payload])).toEqual([
      ["person", "ID1", { name: "Luis Pérez", email: "luis@plant.example" }],
      ["membership", "ID2", { person_id: "ID1", site_id: SITE_B, role: "technician" }],
      ["person", "ID3", { name: "Marta Ruiz" }],
      ["membership", "ID4", { person_id: "ID3", site_id: SITE_B, role: "operator" }],
      ["person", "ID5", { name: "Bob", email: "bob@plant.example" }],
      ["membership", "ID6", { person_id: "ID5", site_id: SITE, role: "technician" }],
    ]);
  });
});

// ----- contracts §71: the update mode ------------------------------------------------------------

describe("people import — update mode (contracts §71)", () => {
  const upsert: PeopleImportContext = {
    ...ctx,
    emails: ["ann@plant.example", "gone@plant.example", "tom@plant.example"],
    mode: "update",
    people: [
      { id: "P-ANN", email: "Ann@Plant.example", name: "Ann", locale: "en", deleted: false },
      { id: "P-GONE", email: "gone@plant.example", name: "Gone", locale: null, deleted: true },
      { id: "P-TOM", email: "tom@plant.example", name: "Tom", locale: null, deleted: false },
    ],
    memberships: [
      { id: "M-ANN", person_id: "P-ANN", site_id: SITE, role: "technician" },
      { id: "M-TOM", person_id: "P-TOM", site_id: SITE, role: "operator" },
    ],
  };

  it("matches headers for the locale", () => {
    expect(autoMapPeopleColumns(["Nombre", "Correo", "Rol", "Planta", "Idioma"])).toEqual([
      "name",
      "email",
      "role",
      "site",
      "locale",
    ]);
  });

  it("mode off keeps the old answer for a known email", () => {
    const rows = [
      ["name", "email"],
      ["Ann", "ann@plant.example"],
    ];
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), {
      ...upsert,
      mode: "report",
    });
    expect(plan.rows.map((r) => [r.action, r.problems.map((p) => p.kind)])).toEqual([
      ["problem", ["email_exists"]],
    ]);
  });

  it("updates name, locale and the role at the row's site; the email never changes", () => {
    const rows = [
      ["name", "email", "role", "site", "locale"],
      // Ann: new name, same locale (any case), role at the northern site where she has none
      ["Ann Lee", "ANN@plant.example", "manager", "Planta Norte", "EN"],
      // Tom: same name, role changes at the main site, a locale
      ["Tom", "tom@plant.example", "technician", "", "es-MX"],
      // a new person stays a create
      ["Nora", "nora@plant.example", "", "", "es"],
    ];
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), upsert);
    expect(plan.rows.map((r) => r.action)).toEqual(["update", "update", "new"]);
    expect(plan.rows[0]?.changes.map((c) => [c.field, c.from, c.to])).toEqual([
      ["name", "Ann", "Ann Lee"],
      ["role", "", "manager"],
    ]);
    let n = 0;
    const writes = peopleWrites(plan, () => `ID${++n}`);
    expect(writes.map((w) => [w.entity, w.kind, w.entity_id, w.payload])).toEqual([
      ["person", "create", "ID1", { name: "Nora", email: "nora@plant.example", locale: "es" }],
      ["membership", "create", "ID2", { person_id: "ID1", site_id: SITE, role: "technician" }],
      ["person", "update", "P-ANN", { name: "Ann Lee" }],
      ["membership", "create", "ID3", { person_id: "P-ANN", site_id: SITE_B, role: "manager" }],
      ["person", "update", "P-TOM", { locale: "es-MX" }],
      ["membership", "update", "M-TOM", { role: "technician" }],
    ]);
  });

  it("a membership with a custom role keeps it while the file's role is the same; another role replaces it (contracts §118.10)", () => {
    const withCustom: PeopleImportContext = {
      ...upsert,
      memberships: [
        {
          id: "M-ANN",
          person_id: "P-ANN",
          site_id: SITE,
          role: "technician",
          custom_role_id: "R1",
        },
        { id: "M-TOM", person_id: "P-TOM", site_id: SITE, role: "operator", custom_role_id: "R2" },
      ],
    };
    const rows = [
      ["name", "email", "role"],
      // same role as the membership's base: nothing to write, the custom role stays
      ["Ann", "ann@plant.example", "technician"],
      // another role: written with the custom role cleared in the same op
      ["Tom", "tom@plant.example", "manager"],
    ];
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), withCustom);
    expect(plan.rows.map((r) => r.action)).toEqual(["unchanged", "update"]);
    const writes = peopleWrites(plan, () => "x");
    expect(writes.map((w) => [w.entity, w.kind, w.entity_id, w.payload])).toEqual([
      ["membership", "update", "M-TOM", { role: "manager", custom_role_id: null }],
    ]);
  });

  it("an empty role leaves the membership; same values are unchanged and send nothing", () => {
    const rows = [
      ["name", "email", "role", "locale"],
      ["Ann", "ann@plant.example", "", ""],
      ["Tom", "tom@plant.example", "operator", ""],
    ];
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), upsert);
    expect(plan.rows.map((r) => r.action)).toEqual(["unchanged", "unchanged"]);
    expect(peopleWrites(plan, () => "x")).toEqual([]);
  });

  it("review2 N6: the importing administrator's own row never changes their own role — noted, the rest of the row still updates", () => {
    const self: PeopleImportContext = {
      ...upsert,
      emails: [...upsert.emails, "root@plant.example"],
      selfId: "P-ROOT",
      people: [
        ...(upsert.people ?? []),
        { id: "P-ROOT", email: "root@plant.example", name: "Root", locale: null, deleted: false },
      ],
      memberships: [
        ...(upsert.memberships ?? []),
        { id: "M-ROOT", person_id: "P-ROOT", site_id: SITE, role: "admin" },
      ],
    };
    const header = ["name", "email", "role", "site"];
    // one data row per plan: two rows with one email are duplicates of each other
    const one = (row: string[], context = self) =>
      planPeopleImport([header, row], autoMapPeopleColumns(header), context);
    const writesOf = (plan: ReturnType<typeof one>) =>
      peopleWrites(plan, () => "x").map((w) => [w.entity, w.entity_id, w.payload]);

    // the file lowers the importer's own role at their site: nothing is written, the row says why
    const lowered = one(["Root", "root@plant.example", "viewer", ""]);
    expect(lowered.rows.map((r) => [r.action, r.problems, r.changes, r.notes])).toEqual([
      ["unchanged", [], [], [{ kind: "own_role" }]],
    ]);
    expect(writesOf(lowered)).toEqual([]);
    // the same row also renames them: the name still updates, the role is left alone
    const renamed = one(["Root Admin", "root@plant.example", "technician", ""]);
    expect(renamed.rows.map((r) => [r.action, r.notes])).toEqual([
      ["update", [{ kind: "own_role" }]],
    ]);
    expect(writesOf(renamed)).toEqual([["person", "P-ROOT", { name: "Root Admin" }]]);
    // at a site where they hold nothing: no membership is made for themselves either
    const elsewhere = one(["Root", "root@plant.example", "viewer", "Planta Norte"]);
    expect(elsewhere.rows.map((r) => [r.action, r.notes])).toEqual([
      ["unchanged", [{ kind: "own_role" }]],
    ]);
    expect(writesOf(elsewhere)).toEqual([]);
    // the role as it is, or no role cell: nothing to say
    expect(
      one(["Root", "root@plant.example", "admin", ""]).rows.map((r) => [r.action, r.notes]),
    ).toEqual([["unchanged", undefined]]);
    // somebody else's row is as before
    const tom = one(["Tom", "tom@plant.example", "technician", ""]);
    expect(tom.rows.map((r) => [r.action, r.notes])).toEqual([["update", undefined]]);
    expect(writesOf(tom)).toEqual([["membership", "M-TOM", { role: "technician" }]]);
    // without a self (an older caller) the plan is what it was
    const nobody = one(["Root", "root@plant.example", "viewer", ""], {
      ...self,
      selfId: undefined,
    });
    expect(nobody.rows.map((r) => r.action)).toEqual(["update"]);
  });

  it("refuses a removed person, a bad locale and what the matrix refuses", () => {
    const rows = [
      ["name", "email", "locale"],
      ["Gone", "gone@plant.example", ""],
      ["Ann", "ann@plant.example", "english please"],
      ["Tom T.", "tom@plant.example", ""],
    ];
    const plan = planPeopleImport(rows, autoMapPeopleColumns(rows[0] ?? []), {
      ...upsert,
      mayWrite: () => false,
    });
    expect(plan.rows.map((r) => r.problems)).toEqual([
      [{ kind: "deleted_exists", email: "gone@plant.example" }],
      [{ kind: "invalid_locale", value: "english please" }],
      [{ kind: "not_allowed", site: "Main plant" }],
    ]);
    expect(peopleWrites(plan, () => "x")).toEqual([]);
  });
});
