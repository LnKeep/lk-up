// Contracts §91.3: a report mailed on a schedule is the report the builder shows. The server runs
// a saved report with `replicaReport` of @lkup/schema over its own store; the builder runs it with
// `useReportSource` over the device's replica. On the demo plant (the golden reports' plant and
// `now`), for every dataset — with groups, measures, a filter with `me`, a period of all time and
// one site or every site — both give the same facts and the same result.

import { normalizeReportSpec, type ReportSpec } from "@lkup/schema";
import { replicaReport } from "@lkup/schema/report-data";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { deviceZone, type ReportSource, useReportSource } from "../lib/report-builder/source.tsx";
import { seedDemoPlantInRig } from "./demo-plant.ts";
import { createRig, SITE_1 } from "./sync-rig.tsx";

/** 10:00 in Los Angeles on 2026-09-27, the golden reports' `now`. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);

beforeEach(async () => {
  await activateLocale("en");
});

function spec(raw: Partial<ReportSpec>): ReportSpec {
  return normalizeReportSpec({ period: { kind: "quarter" }, ...raw });
}

const SPECS: Array<{ spec: ReportSpec; site: string | null }> = [
  {
    spec: spec({
      dataset: "work_orders",
      group: ["asset", "month"],
      metric: { op: "sum", field: "cost" },
    }),
    site: SITE_1,
  },
  {
    spec: spec({ dataset: "work_orders", query: "assignee=me,unassigned", group: ["status"] }),
    site: SITE_1,
  },
  {
    spec: spec({ dataset: "work_orders", date: "done", group: ["type"], period: { kind: "all" } }),
    site: null,
  },
  {
    spec: spec({ dataset: "pm", group: ["person"], metric: { op: "sum", field: "minutes" } }),
    site: SITE_1,
  },
  {
    spec: spec({
      dataset: "downtime",
      group: ["reason"],
      metric: { op: "avg", field: "downtime_hours" },
    }),
    site: SITE_1,
  },
  {
    spec: spec({
      dataset: "movements",
      group: ["reason"],
      metric: { op: "sum", field: "quantity" },
    }),
    site: null,
  },
  {
    spec: spec({
      dataset: "labour",
      group: ["person", "week"],
      metric: { op: "sum", field: "minutes" },
    }),
    site: SITE_1,
  },
  {
    spec: spec({ dataset: "requests", group: ["priority"], period: { kind: "last365" } }),
    site: SITE_1,
  },
  { spec: spec({ dataset: "assets", group: ["category"], period: { kind: "all" } }), site: SITE_1 },
];

function One({ index, out }: { index: number; out: Map<number, ReportSource> }) {
  const item = SPECS[index] as (typeof SPECS)[number];
  out.set(index, useReportSource(item.spec, item.site, NOW));
  return null;
}

describe("the server's run of a saved report equals the builder's (contracts §91.3)", {
  timeout: 120_000,
}, () => {
  it("every dataset, one site or all, a filter with me: the same facts and result", async () => {
    const rig = await createRig(9240, { role: "manager", systemWrites: true });
    await seedDemoPlantInRig(rig, { now: NOW });
    const out = new Map<number, ReportSource>();
    render(
      <rig.App>
        {SPECS.map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of specs
          <One key={i} index={i} out={out} />
        ))}
      </rig.App>,
    );
    await waitFor(() => expect(out.get(0)?.facts.length ?? 0).toBeGreaterThan(0));
    const store = rig.node.view();
    const personId = rig.person.actor_id;
    let nonEmpty = 0;
    SPECS.forEach((item, i) => {
      const device = out.get(i) as ReportSource;
      const server = replicaReport(store, item.spec, item.site, NOW, personId, deviceZone());
      expect(server.range, `range ${i}`).toEqual(device.range);
      expect(server.facts, `facts ${i}`).toEqual(device.facts);
      expect(server.result, `result ${i}`).toEqual(device.result);
      if (server.facts.length > 0) nonEmpty += 1;
    });
    // the demo plant has rows for (almost) every dataset: the comparison is not vacuous
    expect(nonEmpty).toBeGreaterThanOrEqual(SPECS.length - 1);
  });
});
