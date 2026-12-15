// Contracts §120.7 as a property: random people (emails that collide in case, deleted people,
// contractors, roles per site with administrators, no membership), random links and random claims →
// `SsoService.resolve` (then `commitResolution`, which the finish runs to write a link or a new
// person) equals an oracle written apart, by the rules' text. The oracle knows no
// database and no service code: it is given the model of the people, the links, the provider's
// switches and the claims, and says who the identity is, or why nobody. `roleAt` of the schema, per
// site, answers «an administrator at any site».
//
// The owner's decision of 2026-10-04 (review M1) is in the model: every person has `email_by` — `other`
// (the newest `email` line of `change_log` was written by someone else, and it is the card's address:
// made by an administrator, the import, a pair request, SSO), `self` (the person wrote it) or `none`
// (no line) — made by writing or deleting that line. The oracle drops the candidates whose `email_by`
// is not `other` BEFORE «exactly one»; auto-create still counts every card.
//
// Besides the verdict: never the system actor or a contractor; never a create above operator (and
// at most one person per sign-in, with one membership); never a second identity per person and
// provider; `resolve` itself writes nothing new; a link is written (at the commit) exactly when the oracle says the address linked a person who may sign in; `maySignIn`
// (the predicate the finish asks again) agrees with the oracle for every person of the pool.

import { type Actor, ROLES, type Role, roleAt, SYSTEM_ACTOR_ID, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type SsoProviderRow,
  type SsoResolved,
  type SsoResolveRefusal,
  SsoService,
} from "./sso.ts";
import type { SsoClaims } from "./sso-oidc.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const NOW = Date.UTC(2026, 9, 4, 12, 0, 0);
const ISSUER = "https://idp.plant.example/realms/plant";
const SUBS = ["s0", "s1", "s2", "s3", "s4", "s5"] as const;

// ----- the model of the people ----------------------------------------------------------------

interface Membership {
  site: string;
  role: Role;
}

/** Who wrote the card's address (120.7 step 3): another person, the person, or no line says. */
type EmailBy = "other" | "self" | "none";

interface ModelPerson {
  id: string;
  email: string | null;
  /** Who wrote `email`: only `other` counts for a link by address. */
  email_by: EmailBy;
  kind: "staff" | "contractor";
  deleted: boolean;
  memberships: Membership[];
}

let server: TestServer;
let service: SsoService;
let siteA = "";
let siteB = "";
let providerId = "";
/** The pool the world is built with, then the people the sign-ins made. */
const people: ModelPerson[] = [];

/** The role the oracle gives a person: the highest of their live memberships, or none. */
function highest(p: ModelPerson): Role | null {
  if (p.memberships.length === 0) return null;
  return p.memberships
    .map((m) => m.role)
    .sort((a, b) => ROLES.indexOf(b) - ROLES.indexOf(a))[0] as Role;
}

/** «An administrator at any site», by `roleAt` of the schema over the person's own sites and roles. */
function adminAtAnySite(p: ModelPerson): boolean {
  const role = highest(p);
  if (role === null) return false;
  const actor: Actor = {
    person_id: p.id,
    role,
    site_ids: p.memberships.map((m) => m.site),
    site_roles: Object.fromEntries(p.memberships.map((m) => [m.site, m.role])),
  };
  return actor.site_ids.some((s) => roleAt(actor, s) === "admin");
}

const norm = (email: string | null): string | null =>
  email === null ? null : email.trim().toLowerCase();

/** Whether the model's person may get a session (§120.7 step 5): live, staff, with a role. */
function mayOracle(p: ModelPerson | undefined): boolean {
  return (
    p !== undefined &&
    p.id !== SYSTEM_ACTOR_ID &&
    !p.deleted &&
    p.kind === "staff" &&
    highest(p) !== null
  );
}

// ----- the oracle -----------------------------------------------------------------------------

interface Config {
  domains: string[];
  linkByEmail: boolean;
  autoCreate: boolean;
}

interface Links {
  /** subject → person id. */
  bySub: Map<string, string>;
  /** person ids with an identity here. */
  persons: Set<string>;
}

type Verdict =
  | { kind: "person"; id: string; how: "link" | "email" }
  | { kind: "create" }
  | { kind: "domain_not_allowed" }
  | { kind: "not_linked" }
  /** `linked`: the person was found by the address (no row is written: `no_access` comes before any link). */
  | { kind: "no_access"; linked: boolean };

interface Claims {
  sub: string;
  email: string | undefined;
  email_verified: unknown;
  xms_edov: unknown;
  name: string | undefined;
  hd: string | undefined;
}

function oracle(cfg: Config, links: Links, c: Claims): Verdict {
  // «verified_email»: a string with one @, at most 200 characters (after trim and lower case), and a
  // verification claim that is the boolean true.
  let verified: string | null = null;
  if (typeof c.email === "string") {
    // an address with any non-ASCII character is never an identifier (the Kelvin sign folds to k)
    const ascii = [...c.email.trim()].every((ch) => (ch.codePointAt(0) ?? 0) <= 0x7f);
    const e = c.email.trim().toLowerCase();
    const wellFormed = ascii && e.length > 0 && e.length <= 200 && e.split("@").length === 2;
    if (wellFormed && (c.email_verified === true || c.xms_edov === true)) verified = e;
  }
  // 1. domains
  if (cfg.domains.length > 0) {
    if (verified === null) return { kind: "domain_not_allowed" };
    if (!cfg.domains.includes(verified.split("@")[1] as string))
      return { kind: "domain_not_allowed" };
    if (typeof c.hd === "string" && !cfg.domains.includes(c.hd.trim().toLowerCase())) {
      return { kind: "domain_not_allowed" };
    }
  }
  // 2. the link
  const linked = links.bySub.get(c.sub);
  let target: { id: string; how: "link" | "email" } | null = linked
    ? { id: linked, how: "link" }
    : null;
  if (!target) {
    if (verified === null) return { kind: "not_linked" };
    // 3. by email: the live staff people with the address
    const holders = people.filter(
      (p) => !p.deleted && p.kind === "staff" && norm(p.email) === verified,
    );
    // an address the person wrote themselves (or nothing vouches for) is dropped before «exactly one»
    const staff = holders.filter((p) => p.email_by === "other");
    if (cfg.linkByEmail && holders.length > 0) {
      met.set(
        "email_dropped",
        (met.get("email_dropped") ?? 0) + (staff.length < holders.length ? 1 : 0),
      );
      // none left: step 4 finds the address taken (every card counts there) — nobody is linked or created
      if (staff.length !== 1) return { kind: "not_linked" };
      const only = staff[0] as ModelPerson;
      if (adminAtAnySite(only)) return { kind: "not_linked" };
      if (links.persons.has(only.id)) return { kind: "not_linked" };
      target = { id: only.id, how: "email" };
    } else {
      // 4. auto-create: nobody at all (live or deleted, staff or contractor) has the address
      if (!cfg.autoCreate || cfg.domains.length === 0) return { kind: "not_linked" };
      if (people.some((p) => norm(p.email) === verified)) return { kind: "not_linked" };
      return { kind: "create" };
    }
  }
  // 5. may sign in
  if (!mayOracle(people.find((p) => p.id === target.id))) {
    return { kind: "no_access", linked: target.how === "email" };
  }
  return { kind: "person", id: target.id, how: target.how };
}

// ----- the world ------------------------------------------------------------------------------

const t = () => server.clock.now();

/** The newest `email` line of the person in `change_log` (the one 120.7 step 3 reads). */
const EMAIL_LINES =
  "root_entity = 'person' AND root_id = $id AND entity = 'person' AND entity_id = $id AND json_extract(fields, '$.email') IS NOT NULL";

/** Makes the model's `email_by` true in the table: the newest line signed by the person, or no line. */
function setEmailBy(id: string, by: EmailBy): void {
  const db = server.runtime.db;
  if (by === "self") {
    db.run(
      `UPDATE change_log SET actor_id = $id WHERE id = (SELECT MAX(id) FROM change_log WHERE ${EMAIL_LINES})`,
      { id },
    );
  } else if (by === "none") {
    db.run(`DELETE FROM change_log WHERE ${EMAIL_LINES}`, { id });
  }
}

async function make(spec: {
  email: string | null;
  /** Who wrote the address (default another: the way a card is made by an administrator). */
  emailBy?: EmailBy;
  kind?: "staff" | "contractor";
  deleted?: boolean;
  memberships?: Array<{ site: "A" | "B"; role: Role }>;
  lost?: Array<{ site: "A" | "B"; role: Role }>;
}): Promise<void> {
  const id = ulid(t());
  const site = (s: "A" | "B") => (s === "A" ? siteA : siteB);
  const writes = [
    {
      entity: "person",
      entity_id: id,
      kind: "create" as const,
      payload: {
        name: `P ${people.length}`,
        ...(spec.email === null ? {} : { email: spec.email }),
        ...(spec.kind === "contractor" ? { kind: "contractor", contractor_site_id: siteA } : {}),
        created_at: t(),
        updated_at: t(),
      },
    },
    ...[...(spec.memberships ?? []), ...(spec.lost ?? [])].map((m) => ({
      entity: "membership",
      entity_id: ulid(t()),
      kind: "create" as const,
      payload: {
        person_id: id,
        site_id: site(m.site),
        role: m.role,
        created_at: t(),
        updated_at: t(),
      },
    })),
  ];
  const created = await server.runtime.instanceOps(writes);
  expect(created.rejected).toEqual([]);
  const after = [];
  for (const m of spec.lost ?? []) {
    const row = [...server.runtime.authority.store.scan("membership")].find(
      (s) => s.cls === "editable" && s.fields.person_id === id && s.fields.site_id === site(m.site),
    );
    if (row)
      after.push({
        entity: "membership",
        entity_id: row.entity_id,
        kind: "delete" as const,
        payload: { deleted_at: t() },
      });
  }
  if (spec.deleted)
    after.push({
      entity: "person",
      entity_id: id,
      kind: "delete" as const,
      payload: { deleted_at: t() },
    });
  if (after.length > 0) expect((await server.runtime.instanceOps(after)).rejected).toEqual([]);
  if (spec.email !== null) setEmailBy(id, spec.emailBy ?? "other");
  people.push({
    id,
    email: spec.email,
    email_by: spec.email === null ? "none" : (spec.emailBy ?? "other"),
    kind: spec.kind ?? "staff",
    deleted: spec.deleted ?? false,
    memberships: (spec.memberships ?? []).map((m) => ({ site: site(m.site), role: m.role })),
  });
}

beforeAll(async () => {
  server = await createTestServer({ clock: new testkit.ManualClock(NOW) });
  siteA = mainSiteId(server);
  const org = [...server.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  siteB = ulid(t());
  const made = await server.runtime.instanceOps([
    {
      entity: "site",
      entity_id: siteB,
      kind: "create",
      payload: {
        org_id: org,
        name: "Plant B",
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: t(),
        updated_at: t(),
      },
    },
  ]);
  expect(made.rejected).toEqual([]);
  // the pool: addresses that collide in case, roles per site with administrators, a deleted person,
  // a contractor, a person with no membership and one who lost it
  await make({ email: "ann@plant.example", memberships: [{ site: "A", role: "technician" }] });
  await make({ email: "ANN@plant.example", memberships: [{ site: "A", role: "viewer" }] });
  await make({
    email: "bob@plant.example",
    memberships: [
      { site: "A", role: "manager" },
      { site: "B", role: "operator" },
    ],
  });
  await make({ email: "cat@plant.example", memberships: [{ site: "A", role: "admin" }] });
  await make({
    email: "dan@plant.example",
    memberships: [
      { site: "A", role: "viewer" },
      { site: "B", role: "admin" },
    ],
  });
  await make({
    email: "eve@plant.example",
    deleted: true,
    memberships: [{ site: "A", role: "technician" }],
  });
  await make({ email: "fay@plant.example", kind: "contractor" });
  await make({ email: "gus@plant.example" });
  await make({ email: null, memberships: [{ site: "A", role: "technician" }] });
  await make({ email: "hal@other.example", memberships: [{ site: "A", role: "operator" }] });
  await make({ email: "ivy@plant.example", memberships: [{ site: "B", role: "technician" }] });
  await make({ email: "Jon@Plant.Example", memberships: [{ site: "A", role: "technician" }] });
  await make({ email: "twin@plant.example", memberships: [{ site: "A", role: "technician" }] });
  await make({ email: "twin@plant.example", memberships: [{ site: "B", role: "viewer" }] });
  await make({ email: "kate@plant.example", memberships: [{ site: "A", role: "technician" }] });
  await make({ email: "lee@plant.example", lost: [{ site: "A", role: "technician" }] });
  await make({
    email: "zoe@plant.example",
    memberships: [
      { site: "A", role: "admin" },
      { site: "B", role: "operator" },
    ],
  });
  // M1 (120.7 step 3): addresses the person wrote, or no line vouches for; a copy beside a card an
  // administrator made (it neither links nor blocks); two copies and nobody else
  await make({
    email: "sam@plant.example",
    emailBy: "self",
    memberships: [{ site: "A", role: "technician" }],
  });
  await make({
    email: "nia@plant.example",
    emailBy: "none",
    memberships: [{ site: "A", role: "technician" }],
  });
  await make({ email: "cop@plant.example", memberships: [{ site: "A", role: "technician" }] });
  await make({
    email: "cop@plant.example",
    emailBy: "self",
    memberships: [{ site: "B", role: "viewer" }],
  });
  await make({
    email: "dup@plant.example",
    emailBy: "self",
    memberships: [{ site: "A", role: "technician" }],
  });
  await make({
    email: "dup@plant.example",
    emailBy: "self",
    memberships: [{ site: "B", role: "technician" }],
  });
  await make({
    email: "oldy@plant.example",
    emailBy: "self",
    memberships: [{ site: "A", role: "admin" }],
  });
  const res = await server.runtime.sso.saveProvider(
    {
      name: "Plant SSO",
      issuer: ISSUER,
      client_id: "c",
      client_secret: "s",
      redirect_base: "https://cmms.plant.example:8434",
      enabled: false,
    },
    { person_id: SYSTEM_ACTOR_ID },
  );
  expect(res.ok).toBe(true);
  providerId = server.runtime.sso.provider()?.id ?? "";
  service = server.runtime.sso;
  expect(service).toBeInstanceOf(SsoService);
});

afterAll(() => {
  server.destroy();
});

// ----- the arbitraries ------------------------------------------------------------------------

const emailUniverse = (): Array<string | undefined> => {
  const out: Array<string | undefined> = [
    undefined,
    "",
    "plain",
    "a@b@c.example",
    "nobody@plant.example",
    "new1@plant.example",
    "NEW1@Plant.example",
    "new2@other.example",
    "\u212Aate@plant.example",
    "x".repeat(190) + "@plant.example",
    "y".repeat(210) + "@plant.example",
  ];
  for (const p of people) {
    if (p.email === null) continue;
    out.push(p.email, p.email.toUpperCase(), ` ${p.email.toLowerCase()} `);
  }
  return out;
};

const flag = fc.constantFrom<unknown>(true, true, false, "true", 1, undefined);
const domainsArb = fc.subarray(["plant.example", "other.example"]);

const claimsArb = fc.record({
  sub: fc.constantFrom(...SUBS),
  // an index into the universe of addresses as it is when the run starts (the pool grows with the sign-ins)
  emailPick: fc.oneof(
    fc.nat({ max: 1_000 }),
    fc.constantFrom<string>(
      "gus@plant.example",
      "lee@plant.example",
      "new1@plant.example",
      "x@evil.example",
    ),
  ),
  email_verified: flag,
  xms_edov: flag,
  name: fc.constantFrom(undefined, "Name Surname", "  Padded  ", "", "   ", "n".repeat(250)),
  hd: fc.constantFrom(
    undefined,
    undefined,
    "plant.example",
    "other.example",
    "evil.example",
    "PLANT.EXAMPLE",
  ),
});

const runArb = fc.record({
  domains: domainsArb,
  linkByEmail: fc.boolean(),
  autoCreate: fc.boolean(),
  // links: person index (into the pool) → subject; one per person, one per subject
  links: fc.uniqueArray(fc.tuple(fc.nat({ max: 40 }), fc.constantFrom(...SUBS)), {
    maxLength: 6,
    selector: (l) => l[0],
  }),
  claims: claimsArb,
});

// ----- the property ---------------------------------------------------------------------------

function applyConfig(cfg: Config, linkRows: Array<[string, string]>): SsoProviderRow {
  const db = server.runtime.db;
  db.run(
    "UPDATE sso_provider SET allowed_domains = $d, link_by_email = $l, auto_create = $a, auto_create_site_id = $s WHERE id = $id",
    {
      d: JSON.stringify(cfg.domains),
      l: cfg.linkByEmail ? 1 : 0,
      a: cfg.autoCreate ? 1 : 0,
      s: siteA,
      id: providerId,
    },
  );
  db.run("DELETE FROM sso_identity");
  for (const [person, sub] of linkRows) {
    db.run(
      "INSERT INTO sso_identity (id, provider_id, issuer, subject, person_id, linked_by, linked_at) VALUES ($id, $p, $iss, $sub, $person, 'self', 1)",
      { id: ulid(t()), p: providerId, iss: ISSUER, sub, person },
    );
  }
  return service.provider() as SsoProviderRow;
}

/** What the oracle said over the runs: every branch of the rules must have been met. */
const met = new Map<string, number>();

type RunInput = typeof runArb extends fc.Arbitrary<infer T> ? T : never;

/** A fixed run for `fc.assert`'s `examples`. */
function example(over: {
  domains?: string[];
  autoCreate?: boolean;
  links?: Array<[number, (typeof SUBS)[number]]>;
  sub?: (typeof SUBS)[number];
  email?: string;
  verified?: boolean;
}): [RunInput] {
  return [
    {
      domains: over.domains ?? [],
      linkByEmail: true,
      autoCreate: over.autoCreate ?? false,
      links: over.links ?? [],
      claims: {
        sub: over.sub ?? "s0",
        emailPick: over.email ?? 0, // index 0 of the universe is «no address»
        email_verified: over.verified ?? true,
        xms_edov: undefined,
        name: undefined,
        hd: undefined,
      },
    },
  ];
}

describe("who the identity is, against an oracle (contracts §120.7)", () => {
  it("resolve equals the oracle for random people, links, switches and claims; never the system actor or a contractor; never above operator; never a second identity per person", async () => {
    await fc.assert(
      fc.asyncProperty(runArb, async (run) => {
        const cfg: Config = {
          domains: [...run.domains].sort(),
          linkByEmail: run.linkByEmail,
          autoCreate: run.autoCreate,
        };
        // the links: the model's people by index (modulo the pool as it is now)
        const rows: Array<[string, string]> = [];
        const links: Links = { bySub: new Map(), persons: new Set() };
        const seenSubs = new Set<string>();
        for (const [index, sub] of run.links) {
          const p = people[index % people.length] as ModelPerson;
          if (seenSubs.has(sub) || links.persons.has(p.id)) continue;
          seenSubs.add(sub);
          links.bySub.set(sub, p.id);
          links.persons.add(p.id);
          rows.push([p.id, sub]);
        }
        const provider = applyConfig(cfg, rows);
        const universe = emailUniverse();
        const c: Claims = {
          ...run.claims,
          email:
            typeof run.claims.emailPick === "string"
              ? run.claims.emailPick
              : universe[run.claims.emailPick % universe.length],
        };
        const expected = oracle(cfg, links, c);
        const branch =
          expected.kind === "person"
            ? `person_${expected.how}`
            : expected.kind === "no_access"
              ? `no_access_${expected.linked ? "by_email" : "by_link"}`
              : expected.kind;
        met.set(branch, (met.get(branch) ?? 0) + 1);
        const before = people.length;
        const personRows = () => [...server.runtime.authority.store.scan("person")].length;
        const rowsBefore = personRows();

        const claims = {
          iss: ISSUER,
          sub: c.sub,
          email: c.email ?? null,
          email_verified: c.email_verified ?? null,
          xms_edov: c.xms_edov ?? null,
          name: c.name ?? null,
          hd: c.hd ?? null,
        } as unknown as SsoClaims;
        const verdict = await service.resolve(provider, claims);
        let got: SsoResolved | SsoResolveRefusal;
        if (verdict.ok && "planned" in verdict) {
          // `resolve` only decides: no link and no person yet (the finish writes them)
          expect(verdict.linked_by).toBe(expected.kind === "create" ? "created" : "email");
          expect(
            server.runtime.db.all("SELECT person_id FROM sso_identity"),
            "resolve wrote a link",
          ).toHaveLength(rows.length);
          expect(personRows(), "resolve made a person").toBe(rowsBefore);
          got = await service.commitResolution(provider, claims, verdict);
        } else {
          got = verdict as SsoResolved | SsoResolveRefusal;
        }

        const identities = server.runtime.db.all<{
          person_id: string;
          subject: string;
          linked_by: string;
        }>("SELECT person_id, subject, linked_by FROM sso_identity ORDER BY id");
        // never a second identity per person and provider
        expect(new Set(identities.map((i) => i.person_id)).size).toBe(identities.length);
        expect(new Set(identities.map((i) => i.subject)).size).toBe(identities.length);

        switch (expected.kind) {
          case "domain_not_allowed":
          case "not_linked":
            expect(got).toMatchObject({ ok: false, error: expected.kind });
            expect(identities).toHaveLength(rows.length);
            expect(personRows()).toBe(rowsBefore);
            break;
          case "no_access":
            expect(got).toMatchObject({ ok: false, error: "no_access" });
            // a person who may not sign in gets no link row, by an address or otherwise (`no_access` wins)
            expect(identities).toHaveLength(rows.length);
            expect(personRows()).toBe(rowsBefore);
            break;
          case "person": {
            expect(got).toMatchObject({ ok: true, person_id: expected.id });
            // an existing link writes nothing; an address writes one link (by email)
            expect(personRows()).toBe(rowsBefore);
            expect(identities).toHaveLength(rows.length + (expected.how === "email" ? 1 : 0));
            if (expected.how === "email") {
              expect(identities.find((i) => i.person_id === expected.id)).toMatchObject({
                subject: c.sub,
                linked_by: "email",
              });
            }
            break;
          }
          case "create": {
            expect(got.ok).toBe(true);
            if (!got.ok) break;
            // a person that did not exist: staff, an operator at the site, with the verified address — and nothing more
            expect(people.some((p) => p.id === got.person_id)).toBe(false);
            expect(got.person_id).not.toBe(SYSTEM_ACTOR_ID);
            expect(server.runtime.roleOf(got.person_id)).toBe("operator");
            const state = server.runtime.authority.store.get("person", got.person_id);
            expect(state?.cls === "editable" && state.fields.kind == null).toBe(true);
            const memberships = [...server.runtime.authority.store.scan("membership")].filter(
              (m) =>
                m.cls === "editable" &&
                m.fields.person_id === got.person_id &&
                !m.fields.deleted_at,
            );
            expect(
              memberships.map((m) => [
                m.cls === "editable" && m.fields.site_id,
                m.cls === "editable" && m.fields.role,
              ]),
            ).toEqual([[siteA, "operator"]]);
            expect(personRows()).toBe(rowsBefore + 1);
            expect(identities).toHaveLength(rows.length + 1);
            expect(identities.find((i) => i.person_id === got.person_id)).toMatchObject({
              subject: c.sub,
              linked_by: "created",
            });
            const email = state?.cls === "editable" ? state.fields.email : null;
            people.push({
              id: got.person_id,
              email: typeof email === "string" ? email : null,
              // made by the server (the system actor): another's line
              email_by: "other",
              kind: "staff",
              deleted: false,
              memberships: [{ site: siteA, role: "operator" }],
            });
            break;
          }
        }
        if (expected.kind !== "create") expect(people.length).toBe(before);
        // whoever is signed in is never the system actor or a contractor, and may sign in
        if (got.ok) {
          expect(got.person_id).not.toBe(SYSTEM_ACTOR_ID);
          const who = people.find((p) => p.id === got.person_id);
          expect(who?.kind).toBe("staff");
          expect(mayOracle(who)).toBe(true);
        }
      }),
      {
        numRuns: 200,
        // one run for every branch of the rules, so that the random runs below are never the only witness
        examples: [
          example({ links: [], email: "gus@plant.example" }), // no_access: linked by address, then no role
          example({ domains: ["plant.example"], autoCreate: true, email: "new1@plant.example" }), // create
          example({ links: [], email: "ivy@plant.example" }), // person: by address
          example({ links: [[8, "s1"]], sub: "s1", email: undefined }), // person: by link
          example({ domains: ["plant.example"], email: "x@evil.example" }), // domain_not_allowed
          example({ email: "gus@plant.example", verified: false }), // not_linked
          example({ links: [[5, "s2"]], sub: "s2", email: undefined }), // no_access: the link of a deleted person
          example({ email: "sam@plant.example" }), // M1: written by the person — not linked
          example({ email: "nia@plant.example" }), // M1: no line says who wrote it — not linked
          example({ email: "cop@plant.example" }), // M1: a self-written copy neither links nor blocks — the other card
          example({ email: "dup@plant.example" }), // M1: two copies and nobody else — not linked
          example({ domains: ["plant.example"], autoCreate: true, email: "sam@plant.example" }), // M1: still `email_taken`, no create
        ],
      },
    );
  }, 120_000);

  it("the runs met every branch of the rules (the oracle was not vacuous)", () => {
    for (const branch of [
      "person_link",
      "person_email",
      "create",
      "domain_not_allowed",
      "not_linked",
      "no_access_by_link",
      "no_access_by_email",
      "email_dropped", // M1: a candidate dropped for its writer or its missing line
    ]) {
      expect(met.get(branch) ?? 0, branch).toBeGreaterThan(0);
    }
  });

  it("maySignIn (the predicate the finish asks again) agrees with the oracle for every person of the pool, and refuses the system actor", () => {
    for (const p of people) {
      const verdict = service.maySignIn(p.id);
      expect(verdict.ok, `${p.email ?? p.id}`).toBe(mayOracle(p));
    }
    expect(service.maySignIn(SYSTEM_ACTOR_ID)).toMatchObject({ ok: false });
    expect(service.maySignIn(ulid(NOW))).toMatchObject({ ok: false });
  });
});
