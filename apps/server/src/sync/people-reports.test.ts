// Contracts §156.3: the PDF and Excel files of the per-person Reports blocks (the lists
// `report_labour_by_person` and `report_technician_load`) are refused with `403 module_off` while
// the People reports module is off, for every role; any other list is untouched. The rule is
// `peopleReportsOn` over the organization's settings and the authority's labour: a new plant (the
// first-run seed) is off, the stored switch decides, a plant with no `modules` is on, and a plant
// whose `modules` has no such key follows its labour entries.

import { newOrgModules, ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const TABLE = {
  title: "Report",
  filters: "",
  columns: [{ label: "Person" }, { label: "Hours", align: "end", numeric: true }],
  rows: [["Tom Tech", "1.5"]],
};
const PEOPLE_LISTS = ["report_labour_by_person", "report_technician_load"];

interface Plant {
  s: TestServer;
  admin: TestClient;
  manager: TestClient;
  operator: TestClient;
  org: string;
}

async function plant(newOrgModules?: "core" | "all"): Promise<Plant> {
  const s = await createTestServer(newOrgModules ? { newOrgModules } : {});
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  return { s, admin, manager, operator, org };
}

async function write(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

function setModules(p: Plant, settings: Record<string, unknown>): Promise<void> {
  return write(p.s, [
    {
      entity: "org",
      entity_id: p.org,
      kind: "update",
      payload: { settings, updated_at: p.s.clock.now() },
    },
  ]);
}

/** One work order with one labour entry, written by the instance. */
async function addLabour(p: Plant): Promise<void> {
  const at = p.s.clock.now();
  const wo = ulid(at);
  await write(p.s, [
    {
      entity: "work_order",
      entity_id: wo,
      kind: "create",
      payload: {
        site_id: mainSiteId(p.s),
        title: "Press squeals",
        status: "open",
        created_at: at,
        updated_at: at,
      },
    },
    {
      entity: "labor_entry",
      entity_id: ulid(at + 1),
      kind: "append",
      payload: {
        by: SYSTEM_ACTOR_ID,
        at,
        site_id: mainSiteId(p.s),
        work_order_id: wo,
        person_id: p.admin.person_id,
        minutes: 90,
        rate_at: null,
        worked_on: at,
      },
    },
  ]);
}

async function status(client: TestClient, list: string, kind: "pdf" | "xlsx"): Promise<number> {
  const path = kind === "pdf" ? "/api/print/table.pdf?lang=en" : "/api/print/table.xlsx";
  const res = await client.fetch(path, {
    method: "POST",
    body: JSON.stringify({ list, ...TABLE }),
  });
  return res.status;
}

async function refusal(client: TestClient, list: string): Promise<unknown> {
  const res = await client.fetch("/api/print/table.pdf?lang=en", {
    method: "POST",
    body: JSON.stringify({ list, ...TABLE }),
  });
  return { status: res.status, body: await res.json() };
}

describe("People reports on the server (contracts §156.3)", () => {
  it("a new plant refuses the files of the two per-person blocks, for every role, and no other list", async () => {
    const p = await plant();
    for (const list of PEOPLE_LISTS) {
      for (const client of [p.admin, p.manager, p.operator]) {
        expect(await status(client, list, "pdf"), `${list} pdf`).toBe(403);
        expect(await status(client, list, "xlsx"), `${list} xlsx`).toBe(403);
      }
    }
    expect(await refusal(p.manager, "report_technician_load")).toEqual({
      status: 403,
      body: { error: "module_off", detail: "people_reports" },
    });
    // machine-based blocks and ordinary lists are not people reports
    for (const list of ["report_labour", "report_survey", "report_cost", "work_orders"]) {
      expect(await status(p.manager, list, "pdf"), list).toBe(200);
      expect(await status(p.manager, list, "xlsx"), list).toBe(200);
    }
  });

  it("the administrator's switch opens them; off again closes them", async () => {
    const p = await plant();
    await setModules(p, { modules: { ...newOrgModules(), people_reports: true } });
    for (const list of PEOPLE_LISTS) {
      expect(await status(p.manager, list, "pdf")).toBe(200);
      expect(await status(p.manager, list, "xlsx")).toBe(200);
    }
    await setModules(p, { modules: { ...newOrgModules(), people_reports: false } });
    for (const list of PEOPLE_LISTS) expect(await status(p.manager, list, "pdf")).toBe(403);
  });

  it("a plant with no modules (before §95, or seeded all) keeps them, with or without labour", async () => {
    const p = await plant("all");
    for (const list of PEOPLE_LISTS) {
      expect(await status(p.manager, list, "pdf")).toBe(200);
      expect(await status(p.manager, list, "xlsx")).toBe(200);
    }
  });

  it("a plant whose modules lack the key follows its labour; the stored switch still wins", async () => {
    const p = await plant();
    const { people_reports: _off, ...withoutKey } = newOrgModules();
    await setModules(p, { modules: withoutKey });
    // no labour entry yet: off
    expect(await status(p.manager, "report_labour_by_person", "pdf")).toBe(403);
    await addLabour(p);
    // one live labour entry: on, with nothing written
    for (const list of PEOPLE_LISTS) expect(await status(p.manager, list, "pdf")).toBe(200);
    // the administrator turns it off on a plant with labour: off
    await setModules(p, { modules: { ...withoutKey, people_reports: false } });
    for (const list of PEOPLE_LISTS) expect(await status(p.manager, list, "xlsx")).toBe(403);
  });
});
