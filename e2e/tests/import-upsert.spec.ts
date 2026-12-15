// Upsert import (contracts §71) on the demo plant (the pilot server; the `import-upsert` project of
// playwright.config.ts): the run brings four tagged assets with a text custom field of its own;
// a manager exports Assets as CSV (Settings → Export's `/api/export/assets.csv`), keeps the run's
// rows, changes two names and one custom value, and imports the file with **Update it from the
// file**: the preview says 3 updated and 1 unchanged, the Import writes them, and the export
// afterwards differs from the first in exactly those three cells — the rest round-trips unchanged.

import { expect, type Page, test } from "@playwright/test";
import { formatCsv, parseCsv } from "../../apps/web/src/lib/csv.ts";
import { browserFor, createPerson, pairPerson, sessionToken, usePilot } from "./pilot/pilot.ts";
import { waitForRecord } from "./sync/browser.ts";
import { deletion, now } from "./sync/world.ts";

const pilot = usePilot("IMP");

/** `/api/export/assets.csv` as the signed-in manager: the header and the run's rows. */
async function exportRows(page: Page, url: string, tag: string): Promise<string[][]> {
  const token = await sessionToken(page);
  const res = await page.request.get(`${url}/api/export/assets.csv`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status(), "GET /api/export/assets.csv").toBe(200);
  const rows = parseCsv(await res.text()).rows;
  const header = rows[0] ?? [];
  const code = header.indexOf("code");
  return [header, ...rows.slice(1).filter((r) => (r[code] ?? "").startsWith(`${tag}-`))];
}

test("export assets, change two names and one custom value, import with Update: exactly three fields change", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();
  const label = `Panel tag ${p.tag}`;
  const key = `panel_tag_${p.tag.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;

  // The admin's phone: an asset text field and four machines with a value each.
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const t = now();
  const def = await admin.write({
    entity: "custom_field_def",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      entity: "asset",
      key,
      label,
      kind: "text",
      position: 900,
    },
  });
  const assetIds: string[] = [];
  const valueIds: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const a = await admin.write({
      entity: "asset",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        name: `Pump ${i} ${p.tag}`,
        code: `${p.tag}-${i}`,
        kind: "machine",
        manufacturer: "Grundfos",
      },
    });
    assetIds.push(a.entity_id);
    const v = await admin.write({
      entity: "custom_field_value",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        entity: "asset",
        entity_id: a.entity_id,
        def_id: def.entity_id,
        value: `PT-${i}`,
      },
    });
    valueIds.push(v.entity_id);
  }
  const pushed = await admin.syncOnce();
  expect(pushed.push?.rejected ?? [], "the seed was refused").toEqual([]);

  // The manager's desktop browser: the export, then the import of the edited file.
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  try {
    await page.goto("/assets/import");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets", {
      timeout: 20_000,
    });
    for (const id of assetIds) await waitForRecord(page, "asset", id);
    for (const id of valueIds) await waitForRecord(page, "custom_field_value", id);
    await waitForRecord(page, "custom_field_def", def.entity_id);

    const before = await exportRows(page, p.stand.url, p.tag);
    expect(before).toHaveLength(5);
    const header = before[0] ?? [];
    const col = {
      code: header.indexOf("code"),
      name: header.indexOf("name"),
      custom: header.indexOf(label),
    };
    expect(col.custom, `the export has no "${label}" column`).toBeGreaterThan(col.code);
    const rowOf = (rows: string[][], code: string) => rows.find((r) => r[col.code] === code) ?? [];
    expect(rowOf(before, `${p.tag}-3`)[col.custom]).toBe("PT-3");

    // Two names and one custom value change; everything else is the export as it came.
    const edited = before.map((r) => [...r]);
    const one = rowOf(edited, `${p.tag}-1`);
    one[col.name] = `Pump 1 renamed ${p.tag}`;
    const two = rowOf(edited, `${p.tag}-2`);
    two[col.name] = `Pump 2 renamed ${p.tag}`;
    const three = rowOf(edited, `${p.tag}-3`);
    three[col.custom] = "PT-3B";

    await page.getByTestId("csv-file").setInputFiles({
      name: "assets.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(String.fromCharCode(0xfeff) + formatCsv(edited), "utf8"),
    });
    await expect(page.getByTestId("csv-mapping").getByLabel(`Field for ${label}`)).toHaveValue(
      `cf:${def.entity_id}`,
    );
    // the default reports the existing codes as problems
    await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "4");
    await page.getByTestId("import-mode").getByLabel("Update it from the file").check();
    await expect(page.getByTestId("import-actions")).toHaveText(
      "0 new, 3 updated, 1 unchanged, 0 problems",
    );
    await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
    const preview = page.getByTestId("import-preview");
    const action = (code: string) =>
      preview.locator("tr").filter({ hasText: code }).getByTestId("import-action");
    await expect(action(`${p.tag}-1`)).toHaveAttribute("data-action", "update");
    await expect(action(`${p.tag}-4`)).toHaveAttribute("data-action", "unchanged");
    await action(`${p.tag}-3`).getByText("Update · 1 field").click();
    await expect(action(`${p.tag}-3`)).toContainText(`${label}: PT-3 → PT-3B`);

    await page.getByRole("button", { name: "Import 3 assets" }).click();
    const summary = page.getByTestId("import-summary");
    await expect(summary).toBeVisible({ timeout: 60_000 });
    await expect(summary.getByTestId("import-server")).toHaveText(
      "The server has confirmed everything.",
      { timeout: 60_000 },
    );
    await expect(summary.getByTestId("import-actions")).toHaveText(
      "0 new, 3 updated, 1 unchanged, 0 problems",
    );

    // The export afterwards: exactly the three edited cells differ.
    const after = await exportRows(page, p.stand.url, p.tag);
    const diffs: string[] = [];
    for (const row of before.slice(1)) {
      const code = row[col.code] ?? "";
      const now_ = rowOf(after, code);
      row.forEach((cell, i) => {
        if (now_[i] !== cell) diffs.push(`${code}.${header[i]}: ${cell} → ${now_[i]}`);
      });
    }
    expect(diffs.sort()).toEqual(
      [
        `${p.tag}-1.name: Pump 1 ${p.tag} → Pump 1 renamed ${p.tag}`,
        `${p.tag}-2.name: Pump 2 ${p.tag} → Pump 2 renamed ${p.tag}`,
        `${p.tag}-3.${label}: PT-3 → PT-3B`,
      ].sort(),
    );
  } finally {
    await desk.context.close();
    // the field goes again: the pilot server's other exports keep their columns
    await admin.write({
      entity: "custom_field_def",
      entity_id: def.entity_id,
      kind: "delete",
      payload: deletion(),
    });
    await admin.syncOnce();
  }
});
