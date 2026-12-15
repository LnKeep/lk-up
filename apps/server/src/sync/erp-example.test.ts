// Contracts §123.11: the ERP example (docs/examples/erp-export.mjs) is RUN, as a child process of
// `node`, against the test server over real TLS with a test CA, so it cannot rot. Run 1 writes
// everything the token's person reads; a change is made; run 2 writes only the delta; and the
// failures: the log moved to another epoch (a full export and a note), a revoked token, another CA,
// no token, a token typed on the command line, a state file of another server.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { type EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { laborCost, roundMoney, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { rec, seed, T0, tokenFor } from "./api-testkit.ts";
import { listenTls, otherCa, type TlsFront } from "./https.testkit.ts";
import type { InstanceWrite } from "./runtime.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "docs",
  "examples",
  "erp-export.mjs",
);

const hasNode = spawnSync("node", ["--version"]).status === 0;
if (!hasNode) {
  console.warn(
    "erp-example.test.ts is SKIPPED: `node` is not on PATH, so the example cannot be run",
  );
}

type Row = Record<string, string>;

/** The CSV of the script: a BOM, CRLF records, quoted cells with doubled quotes. */
function parseCsv(text: string): Row[] {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && body[i + 1] === "\n") {
      row.push(cell);
      records.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  expect(cell === "" && row.length === 0, "the file ends with CRLF").toBe(true);
  const [head, ...rest] = records as [string[], ...string[][]];
  return rest.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

interface Plant {
  s: TestServer;
  front: TlsFront;
  dir: string;
  out: string;
  tokenFile: string;
  token: string;
  tokenId: string;
  siteA: string;
  siteB: string;
  mia: string;
  /** What the world holds, for the expected figures. */
  ids: { woA: string; woB: string; part: string; room: string; vendor: string; labor1: string };
  retractLabor1: (at: number) => InstanceWrite;
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function plant(wrap?: (req: Request, next: () => Promise<Response>) => Promise<Response>) {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  cleanups.push(() => s.destroy());
  const siteA = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteBRec = rec(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteBRec]);
  const siteB = siteBRec.entity_id;
  const miaMade = await s.runtime.createPerson({
    name: "Mia Manager",
    role: "manager",
    site_id: siteA,
  });
  const tomMade = await s.runtime.createPerson({
    name: "Tom Tech",
    role: "technician",
    site_id: siteA,
  });
  const bobMade = await s.runtime.createPerson({
    name: "Bob Other",
    role: "technician",
    site_id: siteB,
  });
  if ("ok" in miaMade || "ok" in tomMade || "ok" in bobMade) throw new Error("people");
  await s.runtime.storerooms.runNow();
  await s.runtime.storerooms.settled();
  const roomOf = (site: string): string =>
    [...s.runtime.authority.store.scan("storeroom")].find((r) => r.fields.site_id === site)
      ?.entity_id ?? "";

  const now = (): number => s.clock.now();
  const woA = rec("work_order", { site_id: siteA, title: "Pump leaking" }, now());
  const woB = rec("work_order", { site_id: siteB, title: "Fan noise" }, now());
  const part = rec(
    "part",
    { site_id: siteA, name: "Bearing 6204", manufacturer_part_no: "6204-2RS" },
    now(),
  );
  const vendor = rec("vendor", { site_id: siteA, name: "Acme Supply" }, now());
  const partB = rec("part", { site_id: siteB, name: "Fan belt" }, now());
  const part2 = rec("part", { site_id: siteA, name: "Seal kit" }, now());
  const vendorB = rec("vendor", { site_id: siteB, name: "Other Supply" }, now());
  await seed(s, [woA, woB, part, part2, vendor, partB, vendorB]);
  const roomA = roomOf(siteA);
  const roomB = roomOf(siteB);
  const by = miaMade.person_id;
  const append = (entity: string, payload: Record<string, unknown>, at = now()) =>
    rec(entity, { by, ...payload }, at, "append");

  const labor1Payload = {
    site_id: siteA,
    work_order_id: woA.entity_id,
    person_id: tomMade.person_id,
    minutes: 90,
    rate_at: 37.5,
    worked_on: T0 - 86_400_000,
  };
  const labor1 = append("labor_entry", labor1Payload);
  const labor2 = append("labor_entry", {
    site_id: siteA,
    work_order_id: woA.entity_id,
    person_id: tomMade.person_id,
    minutes: 45,
    rate_at: 33.33,
    worked_on: T0,
    note: "second visit",
  });
  const move = (delta: number, reason: string, extra: Record<string, unknown> = {}) =>
    append("inventory_movement", {
      site_id: siteA,
      part_id: part.entity_id,
      storeroom_id: roomA,
      delta,
      reason,
      ...extra,
    });
  const lines = [
    move(10, "receipt"), // no work order: not a cost
    move(-3, "consumption", { work_order_id: woA.entity_id, unit_cost_at: 4.25 }),
    move(1, "return", { work_order_id: woA.entity_id, unit_cost_at: 4.25 }),
  ];
  const crane = append("additional_cost", {
    site_id: siteA,
    work_order_id: woA.entity_id,
    amount: 120,
    label: "Crane hire",
  });
  const sneaky = append("additional_cost", {
    site_id: siteA,
    work_order_id: woA.entity_id,
    amount: 5,
    label: '=HYPERLINK("http://example.com","click")',
  });
  const po = rec(
    "purchase_order",
    { site_id: siteA, vendor_id: vendor.entity_id, expected_on: "2026-11-01", status: "draft" },
    now(),
  );
  const poLine = (partId: string, qty: number, unit_price: number | null) =>
    rec(
      "purchase_order_line",
      {
        site_id: siteA,
        purchase_order_id: po.entity_id,
        part_id: partId,
        storeroom_id: roomA,
        qty,
        unit_price,
        vendor_part_no: "V-6204",
      },
      now(),
    );
  // what Mia must not see: another site's labour, cost and order
  const otherLabor = append("labor_entry", {
    site_id: siteB,
    work_order_id: woB.entity_id,
    person_id: bobMade.person_id,
    minutes: 60,
    rate_at: 99,
    worked_on: T0,
  });
  const otherCost = append("additional_cost", {
    site_id: siteB,
    work_order_id: woB.entity_id,
    amount: 777,
    label: "Other plant",
  });
  const otherPo = rec("purchase_order", { site_id: siteB, vendor_id: vendorB.entity_id }, now());
  const otherLine = rec(
    "purchase_order_line",
    {
      site_id: siteB,
      purchase_order_id: otherPo.entity_id,
      part_id: partB.entity_id,
      storeroom_id: roomB,
      qty: 1,
    },
    now(),
  );
  await seed(s, [labor1, labor2, ...lines, crane, sneaky, otherLabor, otherCost]);
  await seed(s, [po, otherPo]);
  await seed(s, [poLine(part.entity_id, 10, 2.5), poLine(part2.entity_id, 3, null), otherLine]);

  const issued = await tokenFor(s, miaMade.person_id, "read", null);
  const front = await listenTls((req) => {
    const next = (): Promise<Response> => Promise.resolve(s.app.fetch(req));
    return wrap ? wrap(req, next) : next();
  });
  cleanups.push(() => front.close());
  const dir = mkdtempSync(join(tmpdir(), "lkup-erp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, `${issued.secret}\n`, { mode: 0o600 });
  return {
    s,
    front,
    dir,
    out: join(dir, "out"),
    tokenFile,
    token: issued.secret,
    tokenId: issued.id,
    siteA,
    siteB,
    mia: miaMade.person_id,
    ids: {
      woA: woA.entity_id,
      woB: woB.entity_id,
      part: part.entity_id,
      room: roomA,
      vendor: vendor.entity_id,
      labor1: labor1.entity_id,
    },
    /** The retract of the first labour entry: a retract carries the whole row it cancels. */
    retractLabor1: (at: number) =>
      rec("labor_entry", { ...labor1Payload, by, retracts: labor1.entity_id }, at, "retract"),
  } satisfies Plant;
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The delta folders, oldest first. */
  folders: string[];
}

async function run(
  p: Plant,
  extra: string[] = [],
  env: Record<string, string> = {},
  args?: string[],
  umask?: string,
): Promise<Ran> {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.LKUP_API_TOKEN;
  delete base.NODE_EXTRA_CA_CERTS;
  const argv = args ?? [
    "--server",
    p.front.url,
    "--out",
    p.out,
    "--ca",
    p.front.caPath,
    "--token-file",
    p.tokenFile,
    ...extra,
  ];
  // `umask` runs the script under `sh -c 'umask …; exec node …'`: the modes it asks for are its own
  const child: ChildProcess =
    umask === undefined
      ? spawn("node", [SCRIPT, ...argv], { env: { ...base, ...env } })
      : spawn("sh", ["-c", `umask ${umask}; exec node "$@"`, "sh", SCRIPT, ...argv], {
          env: { ...base, ...env },
        });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer) => {
    stdout += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const [code] = (await once(child as unknown as EventEmitter, "close")) as [number | null];
  return { code, stdout, stderr, folders: foldersOf(p) };
}

const foldersOf = (p: Plant): string[] =>
  existsSync(p.out)
    ? readdirSync(p.out)
        .filter((n) => /^\d{8}T\d{6}Z(-\d+)?$/.test(n))
        .sort()
    : [];

const filesOf = (p: Plant, folder: string): { costs: Row[]; pos: Row[] } => ({
  costs: parseCsv(readFileSync(join(p.out, folder, "costs.csv"), "utf8")),
  pos: parseCsv(readFileSync(join(p.out, folder, "purchase-orders.csv"), "utf8")),
});

const statePath = (p: Plant): string => join(p.out, "state.json");

/** A REST record the way the script reads it, for the expected figures. */
async function rest(p: Plant, path: string): Promise<Record<string, unknown>> {
  const res = await p.s.app.request(`/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${p.token}` },
  });
  return ((await res.json()) as { data: Record<string, unknown> }).data;
}

describe.skipIf(!hasNode)("the ERP example script (contracts §123.11)", () => {
  beforeAll(() => {
    expect(existsSync(SCRIPT)).toBe(true);
  });

  it("run 1 writes everything the person reads; a change; run 2 writes only the delta", async () => {
    const p = await plant();
    const first = await run(p);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toContain("as Mia Manager");
    expect(first.stderr).not.toContain("warning");
    expect(first.folders).toHaveLength(1);
    expect(first.stderr).toMatch(/costs: 6 rows, purchase orders: 2 lines → .*\d{8}T\d{6}Z/);
    // nothing of the token on any stream
    expect(first.stderr + first.stdout).not.toContain(p.token);

    const folder = first.folders[0] as string;
    const one = filesOf(p, folder);
    expect(readFileSync(join(p.out, folder, "costs.csv"), "utf8").startsWith("﻿")).toBe(true);
    expect(readFileSync(join(p.out, folder, "costs.csv"), "utf8")).toContain("\r\n");
    expect(Object.keys(one.costs[0] as Row)).toEqual([
      "source",
      "at",
      "work_order_number",
      "work_order_id",
      "site_id",
      "label",
      "quantity",
      "unit_cost",
      "amount",
      "note",
      "deleted",
      "id",
    ]); // prettier-ignore
    expect(Object.keys(one.pos[0] as Row)).toEqual([
      "po_number",
      "vendor",
      "vendor_part_no",
      "part_code",
      "part",
      "quantity",
      "unit",
      "unit_price",
      "line_total",
      "storeroom",
      "expected_on",
      "note",
      "status",
      "site_id",
      "purchase_order_id",
      "deleted",
      "id",
    ]); // prettier-ignore

    // the figures are those of the same rows through the server's own arithmetic
    const woA = await rest(p, `work-orders/${p.ids.woA}`);
    const bySource = (source: string): Row[] => one.costs.filter((r) => r.source === source);
    expect(one.costs.map((r) => r.source).sort()).toEqual([
      "costs",
      "costs",
      "labor",
      "labor",
      "movements",
      "movements",
    ]); // prettier-ignore
    expect(one.costs.every((r) => r.site_id === p.siteA)).toBe(true); // nothing of the other plant
    expect(one.costs.every((r) => r.work_order_id === p.ids.woA)).toBe(true);
    expect(one.costs.every((r) => r.work_order_number === String(woA.number ?? ""))).toBe(true);
    expect(one.costs.every((r) => r.deleted === "false")).toBe(true);
    expect(JSON.stringify(one)).not.toContain("777");

    const labor = bySource("labor");
    const l1 = labor.find((r) => r.id === p.ids.labor1) as Row;
    expect(l1).toMatchObject({
      label: "Tom Tech",
      quantity: "1.5",
      unit_cost: "37.5",
      amount: String(laborCost(90, 37.5)),
      at: new Date(T0 - 86_400_000).toISOString(),
      note: "",
    });
    const l2 = labor.find((r) => r.id !== p.ids.labor1) as Row;
    expect(l2).toMatchObject({
      quantity: "0.75",
      unit_cost: "33.33",
      amount: String(laborCost(45, 33.33)),
      note: "second visit",
    });

    const part = await rest(p, `parts/${p.ids.part}`);
    const partLabel = `${String(part.code ?? "")} ${String(part.name)}`.trim();
    const moves = bySource("movements");
    const consumption = moves.find((r) => Number(r.quantity) > 0) as Row;
    expect(consumption).toMatchObject({
      label: partLabel,
      quantity: "3",
      unit_cost: "4.25",
      amount: String(roundMoney(3 * 4.25)),
    });
    const returned = moves.find((r) => Number(r.quantity) < 0) as Row;
    expect(returned).toMatchObject({ quantity: "-1", unit_cost: "4.25", amount: "-4.25" });

    const costs = bySource("costs");
    expect(costs.find((r) => r.label === "Crane hire")).toMatchObject({
      quantity: "1",
      unit_cost: "120",
      amount: "120",
    });
    // a formula in a label does not run in a spreadsheet: the quote mark, and the cell is quoted
    const sneaky = costs.find((r) => (r.label ?? "").includes("HYPERLINK")) as Row;
    expect(sneaky.label).toBe('\'=HYPERLINK("http://example.com","click")');
    expect(readFileSync(join(p.out, folder, "costs.csv"), "utf8")).toContain(
      `"'=HYPERLINK(""http://example.com"",""click"")"`,
    );

    // the purchase order: a row per line, the order's words on each
    expect(one.pos).toHaveLength(2);
    const priced = one.pos.find((r) => r.unit_price === "2.5") as Row;
    expect(priced).toMatchObject({
      vendor: "Acme Supply",
      vendor_part_no: "V-6204",
      part: "Bearing 6204",
      quantity: "10",
      line_total: "25",
      expected_on: "2026-11-01",
      status: "draft",
      site_id: p.siteA,
      deleted: "false",
    });
    expect(priced.po_number).toMatch(/^PO-/);
    expect(priced.storeroom).toMatch(/\(.+\)$/);
    const unpriced = one.pos.find((r) => r.unit_price === "") as Row;
    expect(unpriced).toMatchObject({ part: "Seal kit", quantity: "3", line_total: "" });
    expect(new Set(one.pos.map((r) => r.purchase_order_id)).size).toBe(1);

    // the state: the four tokens, and the place it can be re-run from
    const state = JSON.parse(readFileSync(statePath(p), "utf8")) as {
      v: number;
      server: string;
      site: string | null;
      tokens: Record<string, string>;
    };
    expect(state).toMatchObject({ v: 1, server: p.front.url, site: null });
    expect(Object.keys(state.tokens).sort()).toEqual([
      "additional-costs",
      "labor-entries",
      "purchase-orders",
      "stock-movements",
    ]);

    // ----- a change: a new consumption, and the first labour entry retracted -----
    p.s.clock.advance(5_000);
    const by = p.mia;
    const newMove = rec(
      "inventory_movement",
      {
        by,
        site_id: p.siteA,
        part_id: p.ids.part,
        storeroom_id: p.ids.room,
        delta: -2,
        reason: "consumption",
        work_order_id: p.ids.woA,
        unit_cost_at: 4.25,
      },
      p.s.clock.now(),
      "append",
    );
    const retract = p.retractLabor1(p.s.clock.now() + 1);
    await seed(p.s, [newMove, retract]);

    const second = await run(p);
    expect(second.code, second.stderr).toBe(0);
    expect(second.folders).toHaveLength(2);
    expect(second.stderr).toContain("costs: 2 rows, purchase orders: 0 lines");
    const delta = filesOf(p, second.folders[1] as string);
    expect(delta.pos).toEqual([]);
    expect(delta.costs.map((r) => [r.source, r.id, r.deleted]).sort()).toEqual(
      [
        ["labor", p.ids.labor1, "true"],
        ["movements", newMove.entity_id, "false"],
      ].sort(),
    );
    const newRow = delta.costs.find((r) => r.id === newMove.entity_id) as Row;
    expect(newRow).toMatchObject({ quantity: "2", amount: "8.5" });
    // the first folder was not touched
    expect(filesOf(p, folder).costs).toEqual(one.costs);

    // ----- the state's tokens moved to another epoch: the log no longer reaches it -----
    const moved = JSON.parse(readFileSync(statePath(p), "utf8")) as typeof state;
    const strange = ulid(1);
    for (const key of Object.keys(moved.tokens)) moved.tokens[key] = `${strange}.1`;
    writeFileSync(statePath(p), JSON.stringify(moved));
    const third = await run(p);
    expect(third.code, third.stderr).toBe(0);
    expect(third.stderr).toContain("a full export follows");
    expect(third.folders).toHaveLength(3);
    const full = filesOf(p, third.folders[2] as string);
    // everything again: the six rows and the new movement, the retracted labour entry as deleted
    expect(full.costs).toHaveLength(7);
    expect(full.costs.filter((r) => r.deleted === "true").map((r) => r.id)).toEqual([p.ids.labor1]);
    expect(full.pos).toHaveLength(2);
    const healed = JSON.parse(readFileSync(statePath(p), "utf8")) as typeof state;
    expect(Object.values(healed.tokens).some((t) => t.startsWith(`${strange}.`))).toBe(false);
  });

  it("--site narrows every list to one site; a state file of another site or server is exit 2", async () => {
    const p = await plant();
    const a = await run(p, ["--site", p.siteA]);
    expect(a.code, a.stderr).toBe(0);
    expect(a.stderr).toContain("costs: 6 rows, purchase orders: 2 lines");
    // the same state, another site: refused, nothing written
    const before = readFileSync(statePath(p), "utf8");
    const b = await run(p, ["--site", p.siteB]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("belongs to another server or site: delete it to start over");
    expect(b.folders).toHaveLength(1);
    expect(readFileSync(statePath(p), "utf8")).toBe(before);
    // a manager of one site asking for the other site's data gets nothing, not an error
    const other = await run(p, ["--site", p.siteB, "--state", join(p.dir, "other-state.json")]);
    expect(other.code, other.stderr).toBe(0);
    expect(other.stderr).toContain("costs: 0 rows, purchase orders: 0 lines");
    // another server in the state
    const foreign = JSON.parse(before) as { server: string };
    foreign.server = "https://elsewhere.example";
    writeFileSync(statePath(p), JSON.stringify(foreign));
    const c = await run(p, ["--site", p.siteA]);
    expect(c.code).toBe(2);
    expect(c.stderr).toContain("delete it to start over");
  });

  it("a revoked token is exit 1: nothing written, the state unchanged", async () => {
    const p = await plant();
    expect((await run(p)).code).toBe(0);
    const before = readFileSync(statePath(p), "utf8");
    expect(p.s.runtime.apiTokens.revoke(p.tokenId, p.mia)).toBe(true);
    const r = await run(p);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/HTTP 401 invalid_token: /);
    expect(r.stderr + r.stdout).not.toContain(p.token);
    expect(r.folders).toHaveLength(1);
    expect(readFileSync(statePath(p), "utf8")).toBe(before);
  });

  it("another CA is exit 1 with no folder; no CA at all is the same", async () => {
    const p = await plant();
    const stranger = join(p.dir, "stranger.pem");
    writeFileSync(stranger, (await otherCa()).certPem);
    const wrong = await run(p, [], {}, [
      "--server",
      p.front.url,
      "--out",
      p.out,
      "--ca",
      stranger,
      "--token-file",
      p.tokenFile,
    ]); // prettier-ignore
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("could not reach");
    expect(wrong.stderr).toContain("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    expect(wrong.stderr).not.toContain(p.token);
    expect(wrong.folders).toEqual([]);
    expect(existsSync(statePath(p))).toBe(false);
    const none = await run(p, [], {}, [
      "--server",
      p.front.url,
      "--out",
      p.out,
      "--token-file",
      p.tokenFile,
    ]); // prettier-ignore
    expect(none.code).toBe(1);
    expect(none.folders).toEqual([]);
    expect(p.front.hits()).toBe(0);
  });

  it("exit 2: no token, a token that is no token, a token on the command line, http, no --out", async () => {
    const p = await plant();
    const common = ["--server", p.front.url, "--out", p.out, "--ca", p.front.caPath];
    const noToken = await run(p, [], {}, common);
    expect(noToken.code).toBe(2);
    expect(noToken.stderr).toContain("no API token");
    const envToken = await run(p, [], { LKUP_API_TOKEN: p.token }, common);
    expect(envToken.code, envToken.stderr).toBe(0);
    const junk = join(p.dir, "junk");
    writeFileSync(junk, "not-a-token\n");
    const bad = await run(p, [], {}, [...common, "--token-file", junk]);
    expect(bad.code).toBe(2);
    const typed = await run(p, [], {}, [...common, "--token", p.token]);
    expect(typed.code).toBe(2);
    expect(typed.stderr).not.toContain(p.token);
    const typedBare = await run(p, [], {}, [...common, p.token]);
    expect(typedBare.code).toBe(2);
    expect(typedBare.stderr).not.toContain(p.token);
    const http = await run(p, [], {}, [
      "--server",
      "http://127.0.0.1:1",
      "--out",
      p.out,
      "--token-file",
      p.tokenFile,
    ]);
    expect(http.code).toBe(2);
    expect(http.stderr).toContain("https");
    const noOut = await run(p, [], {}, ["--server", p.front.url, "--token-file", p.tokenFile]);
    expect(noOut.code).toBe(2);
    expect(noOut.stderr).toContain("usage:");
  });

  it("a write token works, with a warning that a read token is enough", async () => {
    const p = await plant();
    const write = await tokenFor(p.s, p.mia, "write", null);
    writeFileSync(p.tokenFile, `${write.secret}\n`);
    const r = await run(p);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('warning: a "Read only" token is enough here');
    expect(r.stderr).not.toContain(write.secret);
  });

  describe("a full export says what no longer exists (review of §123 M5)", () => {
    /** The orders of the first site, with their lines, as REST gives them. */
    async function orders(p: Plant): Promise<Array<{ id: string; lines: Array<{ id: string }> }>> {
      const res = await p.s.app.request(
        `/api/v1/purchase-orders?site_id=${p.siteA}&include_deleted=true&limit=500`,
        { headers: { Authorization: `Bearer ${p.token}` } },
      );
      return ((await res.json()) as { data: Array<{ id: string; lines: Array<{ id: string }> }> })
        .data;
    }
    const manifestOf = (p: Plant, folder: string): Record<string, unknown> =>
      JSON.parse(readFileSync(join(p.out, folder, "manifest.json"), "utf8")) as Record<
        string,
        unknown
      >;
    const strange = ulid(1);
    /** The state's tokens moved to another epoch: the next run falls back to a full export. */
    const forgetPlace = (p: Plant): void => {
      const state = JSON.parse(readFileSync(statePath(p), "utf8")) as {
        tokens: Record<string, string>;
      };
      for (const key of Object.keys(state.tokens)) state.tokens[key] = `${strange}.1`;
      writeFileSync(statePath(p), JSON.stringify(state));
    };

    it("a deleted order line is written deleted by a delta AND by a full export; so is a line of a deleted order", async () => {
      const p = await plant();
      const first = await run(p);
      expect(first.code, first.stderr).toBe(0);
      const [order] = await orders(p);
      const [l1, l2] = (order?.lines ?? []).map((l) => l.id);
      expect(l1 && l2).toBeTruthy();
      // the control: a delta announces a deletion
      p.s.clock.advance(1_000);
      await seed(p.s, [rec("purchase_order_line", {}, p.s.clock.now(), "delete", l2 as string)]);
      const second = await run(p);
      expect(second.code, second.stderr).toBe(0);
      expect(
        filesOf(p, second.folders[1] as string).pos.map((r) => [r.id, r.deleted]),
      ).toContainEqual([l2, "true"]);
      // the full export, the log position lost (a restore, 180 days, a deleted state file): the line
      // deleted since is IN the file, deleted — it used to be missing, so an ERP that upserts by id
      // kept it live for ever
      p.s.clock.advance(1_000);
      await seed(p.s, [rec("purchase_order_line", {}, p.s.clock.now(), "delete", l1 as string)]);
      forgetPlace(p);
      const third = await run(p);
      expect(third.code, third.stderr).toBe(0);
      const full = filesOf(p, third.folders[2] as string).pos;
      expect(full.find((r) => r.id === l1)?.deleted).toBe("true");
      expect(full.find((r) => r.id === l2)?.deleted).toBe("true");
      // and a deleted order: all of its lines arrive deleted
      p.s.clock.advance(1_000);
      await seed(p.s, [rec("purchase_order", {}, p.s.clock.now(), "delete", order?.id as string)]);
      forgetPlace(p);
      const fourth = await run(p);
      expect(fourth.code, fourth.stderr).toBe(0);
      const gone = filesOf(p, fourth.folders[3] as string).pos;
      expect(gone.map((r) => r.id).sort()).toEqual([l1, l2].sort());
      expect(gone.every((r) => r.deleted === "true")).toBe(true);
    });

    it("every folder has a manifest.json: full true for a full export, false for a delta", async () => {
      const p = await plant();
      const first = await run(p);
      const one = manifestOf(p, first.folders[0] as string);
      expect(one).toMatchObject({ v: 1, full: true, server: p.front.url, site: null });
      expect(typeof one.at).toBe("string");
      expect(one.lists).toEqual({
        "labor-entries": "full",
        "stock-movements": "full",
        "additional-costs": "full",
        "purchase-orders": "full",
      });
      p.s.clock.advance(1_000);
      const second = await run(p);
      expect(second.code, second.stderr).toBe(0);
      expect(manifestOf(p, second.folders[1] as string)).toMatchObject({ v: 1, full: false });
      expect(manifestOf(p, second.folders[1] as string).lists).toEqual({
        "labor-entries": "changes",
        "stock-movements": "changes",
        "additional-costs": "changes",
        "purchase-orders": "changes",
      });
      // the fallback after a 409 is a full export, marked
      forgetPlace(p);
      const third = await run(p);
      expect(third.stderr).toContain("a full export follows");
      expect(manifestOf(p, third.folders[2] as string)).toMatchObject({ full: true });
      // --site is in it: the full export is of that site
      const site = await run(p, ["--site", p.siteA, "--state", join(p.dir, "site-state.json")]);
      expect(manifestOf(p, site.folders[3] as string)).toMatchObject({ full: true, site: p.siteA });
    });
  });

  describe("the files hold pay rates and the script is careful with what it is given (review of §123 L5)", () => {
    it.skipIf(process.platform === "win32")(
      "the folder is 0700, the files and the state 0600, whatever the umask",
      async () => {
        const p = await plant();
        const r = await run(p, [], {}, undefined, "000");
        expect(r.code, r.stderr).toBe(0);
        const folder = r.folders[0] as string;
        const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
        expect(mode(p.out)).toBe("700");
        expect(mode(join(p.out, folder))).toBe("700");
        for (const file of ["costs.csv", "purchase-orders.csv", "manifest.json"]) {
          expect(mode(join(p.out, folder, file)), file).toBe("600");
        }
        expect(mode(statePath(p))).toBe("600");
        // a later run keeps them so (the state is replaced through a temporary file)
        const again = await run(p, [], {}, undefined, "000");
        expect(again.code, again.stderr).toBe(0);
        expect(mode(statePath(p))).toBe("600");
        expect(readdirSync(p.out).filter((n) => n.endsWith(".tmp"))).toEqual([]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "a token file that others can read is a warning, and the run goes on",
      async () => {
        const p = await plant();
        chmodSync(p.tokenFile, 0o644);
        const r = await run(p);
        expect(r.code, r.stderr).toBe(0);
        expect(r.stderr).toContain(
          "warning: the token file is readable by other users; run chmod 600 on it",
        );
        expect(r.stderr).not.toContain(p.token);
        chmodSync(p.tokenFile, 0o600);
        expect((await run(p)).stderr).not.toContain("readable by other users");
      },
    );

    it("--server with a path, credentials, a query or a fragment is refused (exit 2), nothing done", async () => {
      const p = await plant();
      for (const bad of ["/prefix", "/prefix/", "?x=1", "#top"]) {
        const r = await run(p, [], {}, [
          "--server",
          `${p.front.url}${bad}`,
          "--out",
          p.out,
          "--ca",
          p.front.caPath,
          "--token-file",
          p.tokenFile,
        ]);
        expect(r.code, bad).toBe(2);
        expect(r.stderr, bad).toContain("--server must be a plain address");
        expect(r.folders, bad).toEqual([]);
      }
      const withUser = await run(p, [], {}, [
        "--server",
        p.front.url.replace("https://", "https://user:pw@"),
        "--out",
        p.out,
        "--ca",
        p.front.caPath,
        "--token-file",
        p.tokenFile,
      ]);
      expect(withUser.code).toBe(2);
      expect(withUser.stderr).not.toContain("pw@");
      // the bare address with its slash is fine
      const ok = await run(p, [], {}, [
        "--server",
        `${p.front.url}/`,
        "--out",
        p.out,
        "--ca",
        p.front.caPath,
        "--token-file",
        p.tokenFile,
      ]);
      expect(ok.code, ok.stderr).toBe(0);
    });

    it("the README says the folder holds pay rates, what a full export is, and what to do with a row it lacks", () => {
      const readme = readFileSync(join(dirname(SCRIPT), "README.md"), "utf8").replace(/\s+/g, " ");
      expect(readme).toContain("The folder holds pay rates");
      expect(readme).toContain("manifest.json");
      expect(readme).toContain('"full": true');
      expect(readme).toContain("After a full export, retire what is absent");
      expect(readme).toContain("is **not** in it");
      expect(readme).toContain("a path, a user name, a query or a fragment is refused (exit 2)");
    });

    it("control characters in what the server says never reach the terminal", async () => {
      const esc = String.fromCharCode(0x1b);
      const bel = String.fromCharCode(0x07);
      const csi = String.fromCharCode(0x9b);
      const p = await plant(async (req, next) => {
        if (new URL(req.url).pathname === "/api/v1/me") {
          return new Response(
            JSON.stringify({
              error: `evil${esc}[2J`,
              message: `line one\nline two${bel}${csi}31m end`,
            }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }
        return next();
      });
      const r = await run(p);
      expect(r.code).toBe(1);
      for (const ch of [esc, bel, csi, "\r"]) expect(r.stderr).not.toContain(ch);
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe("HTTP 500 evil [2J: line one line two 31m end");
    });
  });

  it("waits out a 429 (Retry-After) and goes on", async () => {
    let limited = false;
    const p = await plant(async (req, next) => {
      if (!limited && new URL(req.url).pathname === "/api/v1/me") {
        limited = true;
        return new Response(JSON.stringify({ error: "rate_limited", message: "Slow down." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        });
      }
      return next();
    });
    const started = Date.now();
    const r = await run(p);
    expect(r.code, r.stderr).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(r.stderr).toContain("as Mia Manager");
  });
});
