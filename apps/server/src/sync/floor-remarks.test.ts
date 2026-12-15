// Contracts §169.2 through the runtime: `GET /api/floor-remarks` tells a manager or an administrator
// how many floor-only remarks there are — today at the site and per machine in the repeat window —
// and nothing else. An operator, a technician and a viewer are refused; another site's manager gets
// nothing of this site; no id, title, text or name of a remark is ever in the answer.

import { afterEach, describe, expect, it } from "vitest";
import type { FloorRemarkBody } from "./floor-remarks.ts";
import {
  type HistoryWorld,
  historyServers,
  historyWorld,
  syncAll,
  write,
} from "./history-testkit.ts";
import { inviteFor, pairClient, type TestClient, woPayload } from "./testkit.ts";

afterEach(() => {
  for (const s of historyServers.splice(0)) s.destroy();
});

async function figures(client: TestClient): Promise<{ status: number; body: FloorRemarkBody }> {
  const res = await client.fetch("/api/floor-remarks");
  return { status: res.status, body: (await res.json()) as FloorRemarkBody };
}

/** Olive's remark on `asset`; `floor` makes it floor-only. Returns its id. */
async function remark(
  w: HistoryWorld,
  asset: string,
  title: string,
  floor: boolean,
  extra: Record<string, unknown> = {},
): Promise<string> {
  return write(w, w.olive, "request", "create", {
    site_id: w.site,
    asset_id: asset,
    kind: "remark",
    floor_only: floor,
    title,
    description: `${title} — words only the floor reads`,
    status: "new",
    reporter_id: w.olive.person_id,
    reporter_name: "Olive Secretname",
    created_at: w.s.clock.now(),
    ...extra,
  });
}

describe("GET /api/floor-remarks (contracts §169.2)", () => {
  it("a manager gets today's number and the machines' numbers, counts only", async () => {
    const w = await historyWorld();
    const press = await write(w, w.mia, "asset", "create", { site_id: w.site, name: "Press 4" });
    const filler = await write(w, w.mia, "asset", "create", { site_id: w.site, name: "Filler 3" });
    const ids = [
      await remark(w, press, "Guard is loose", true),
      await remark(w, press, "Belt squeaks badly", true),
      await remark(w, filler, "Smell of burning", true),
    ];
    // not counted: a remark everyone reads, a plain request, a removed floor-only remark
    await remark(w, press, "Open to all", false);
    await write(w, w.olive, "request", "create", {
      site_id: w.site,
      asset_id: press,
      title: "A plain request",
      status: "new",
      reporter_id: w.olive.person_id,
    });
    const gone = await remark(w, press, "Taken back", true);
    await write(w, w.admin, "request", "delete", { deleted_at: w.s.clock.now() }, gone);
    await syncAll(w);

    const { status, body } = await figures(w.mia);
    expect(status).toBe(200);
    expect(body.sites).toHaveLength(1);
    const site = body.sites[0];
    expect(site?.site_id).toBe(w.site);
    expect(site?.today).toBe(3);
    expect(site?.machines).toEqual({ [press]: 2, [filler]: 1 });
    expect(Object.keys(site ?? {}).sort()).toEqual(["date", "machines", "site_id", "today"]);

    // counts only: not an id, a title, a word or a name of any remark
    const text = JSON.stringify(body);
    for (const id of ids) expect(text).not.toContain(id);
    for (const word of ["Guard", "Belt", "Smell", "words only", "Olive", "Secretname"]) {
      expect(text).not.toContain(word);
    }
    // the manager's own device holds none of them: the number is the only way to know
    expect([...w.mia.node.replica.scan("request")].map((r) => r.entity_id)).not.toContain(ids[0]);
  });

  it("an administrator gets the same numbers; the answer does not depend on who asks", async () => {
    const w = await historyWorld();
    const press = await write(w, w.mia, "asset", "create", { site_id: w.site, name: "Press 4" });
    await remark(w, press, "Guard is loose", true);
    await syncAll(w);
    const manager = await figures(w.mia);
    const admin = await figures(w.admin);
    expect(admin.status).toBe(200);
    expect(admin.body).toEqual(manager.body);
  });

  it("refuses an operator, a technician, a viewer and a request without a session", async () => {
    const w = await historyWorld();
    for (const c of [w.olive, w.oscar, w.tom, w.vic, w.eve]) {
      const res = await c.fetch("/api/floor-remarks");
      expect(res.status, c.person_id).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
    const bare = await w.s.app.request("/api/floor-remarks");
    expect(bare.status).toBe(401);
  });

  it("another site's manager gets the figures of their own site only", async () => {
    const w = await historyWorld();
    const press = await write(w, w.mia, "asset", "create", { site_id: w.site, name: "Press 4" });
    await remark(w, press, "Guard is loose", true);
    const code = (await inviteFor(w.admin, "Max", "manager", w.other)).code;
    const max = await pairClient(w.s, code, "phone", "Max");
    await max.sync();
    await syncAll(w);
    const { status, body } = await figures(max);
    expect(status).toBe(200);
    expect(body.sites.map((s) => [s.site_id, s.today, s.machines])).toEqual([[w.other, 0, {}]]);
  });

  it("the machines' numbers stop at the machine's last real work order, which a quick fix is not", async () => {
    const w = await historyWorld();
    const press = await write(w, w.mia, "asset", "create", { site_id: w.site, name: "Press 4" });
    await remark(w, press, "one", true);
    await remark(w, press, "two", true);
    // a quick fix (the band-aid) cuts nothing
    await write(
      w,
      w.tom,
      "work_order",
      "create",
      woPayload(w.site, w.s.clock.now(), {
        asset_id: press,
        status: "done",
        quick_fix: true,
        assignee_id: w.tom.person_id,
        closed_by: w.tom.person_id,
        closed_at: w.s.clock.now(),
      }),
    );
    await syncAll(w);
    expect((await figures(w.mia)).body.sites[0]?.machines).toEqual({ [press]: 2 });
    // a real corrective work order made now answers what came before it
    await write(
      w,
      w.mia,
      "work_order",
      "create",
      woPayload(w.site, w.s.clock.now(), { asset_id: press }),
    );
    await remark(w, press, "three", true);
    await syncAll(w);
    expect((await figures(w.mia)).body.sites[0]?.machines).toEqual({ [press]: 1 });
    // and a remark older than 14 days is out of the window
    await remark(w, press, "old", true, { created_at: w.s.clock.now() - 15 * 86_400_000 });
    await syncAll(w);
    expect((await figures(w.mia)).body.sites[0]?.machines).toEqual({ [press]: 1 });
  });
});
