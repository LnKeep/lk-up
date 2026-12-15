// Contracts §140: the CSV source takes an Excel workbook — the hinted sheet first, a picker when
// several sheets have rows, the old .xls and junk refused with a message; CSV still works.

import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../lib/download.ts", () => ({
  saveBlob: vi.fn(async () => "downloaded"),
  canSaveFiles: () => true,
}));

import { CsvSource, pickSheet } from "../components/CsvImport.tsx";
import { activateLocale, i18n } from "../i18n.ts";
import { saveBlob } from "../lib/download.ts";
import { xlsxFile } from "../lib/xlsx-fixture.ts";
import { readXlsx } from "../lib/xlsx-read.ts";

beforeAll(async () => {
  await activateLocale("en");
});

function mount(
  onRows: (rows: string[][], name?: string) => void,
  sheetHint?: string[],
  template?: { name: string; text: string },
) {
  return render(
    <I18nProvider i18n={i18n}>
      <CsvSource
        onRows={onRows}
        placeholder="name,code"
        sheetHint={sheetHint}
        template={template}
      />
    </I18nProvider>,
  );
}

function choose(file: File): void {
  fireEvent.change(screen.getByTestId("csv-file"), { target: { files: [file] } });
}

async function alertText(): Promise<string> {
  return (await screen.findByRole("alert")).textContent ?? "";
}

describe("CsvSource with a workbook (contracts §140)", () => {
  it("reads the hinted sheet, offers the other sheets with rows, re-reads on a change", async () => {
    const onRows = vi.fn();
    mount(onRows, ["asset", "activo"]);
    choose(
      xlsxFile(
        {
          styles: [0, 14],
          sheets: [
            { name: "Read me", cells: { A1: "Fill the Assets sheet", A2: "then import it" } },
            {
              name: "Assets",
              cells: {
                A1: "name",
                B1: "code",
                C1: "purchase date",
                A2: "Press 200 t",
                B2: "007",
                C2: { v: 46300, s: 1 },
              },
            },
            { name: "Notes" },
          ],
        },
        "plant.xlsx",
      ),
    );
    await waitFor(() => expect(onRows).toHaveBeenCalledTimes(1));
    expect(onRows).toHaveBeenLastCalledWith(
      [
        ["name", "code", "purchase date"],
        ["Press 200 t", "007", "2026-10-05"],
      ],
      "plant.xlsx",
    );
    const sheet = screen.getByTestId("xlsx-sheet") as HTMLSelectElement;
    expect(sheet.value).toBe("1");
    expect([...sheet.options].map((o) => o.textContent)).toEqual(["Read me", "Assets"]);
    fireEvent.change(sheet, { target: { value: "0" } });
    expect(onRows).toHaveBeenCalledTimes(2);
    expect(onRows).toHaveBeenLastCalledWith(
      [["Fill the Assets sheet"], ["then import it"]],
      "plant.xlsx",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("one sheet: no picker; a header-only sheet is the CSV problem; no hint → the first sheet", async () => {
    const onRows = vi.fn();
    mount(onRows);
    choose(xlsxFile({ sheets: [{ name: "Only", cells: { A1: "name", B1: "code", A2: "x" } }] }));
    await waitFor(() => expect(onRows).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("xlsx-sheet")).toBeNull();
    choose(xlsxFile({ sheets: [{ name: "Header", cells: { A1: "name" } }] }));
    expect(await alertText()).toBe("The file has a header but no rows.");
    expect(onRows).toHaveBeenCalledTimes(1);
    choose(
      xlsxFile({
        sheets: [
          { name: "Empty" },
          { name: "First", cells: { A1: "h", A2: "1" } },
          { name: "Second", cells: { A1: "h", A2: "2" } },
        ],
      }),
    );
    await waitFor(() => expect(onRows).toHaveBeenCalledTimes(2));
    expect(onRows).toHaveBeenLastCalledWith([["h"], ["1"]], "book.xlsx");
    expect((screen.getByTestId("xlsx-sheet") as HTMLSelectElement).value).toBe("0");
  });

  it("refuses an old .xls, junk named .xlsx and a workbook without rows; still reads CSV", async () => {
    const onRows = vi.fn();
    mount(onRows);
    const ole = new Uint8Array(32);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    choose(new File([ole], "old.xls"));
    expect(await alertText()).toContain("This is an old Excel file (.xls)");
    choose(new File([new TextEncoder().encode("junk")], "broken.xlsx"));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "could not be read as an Excel workbook",
      ),
    );
    choose(xlsxFile({ sheets: [{ name: "A" }, { name: "B" }] }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("The workbook has no rows on any sheet."),
    );
    expect(onRows).not.toHaveBeenCalled();
    choose(new File(["name;code\r\nPress;PR-01\r\n"], "assets.csv", { type: "text/csv" }));
    await waitFor(() =>
      expect(onRows).toHaveBeenCalledWith(
        [
          ["name", "code"],
          ["Press", "PR-01"],
        ],
        "assets.csv",
      ),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("xlsx-sheet")).toBeNull();
  });
});

describe("pickSheet", () => {
  it("the first sheet whose name holds a hint, case-insensitively, else the first", () => {
    const sheets = [
      { name: "Read me", rows: [] },
      { name: "Activos", rows: [] },
      { name: "Spare parts", rows: [] },
    ];
    expect(pickSheet(sheets, ["asset", "activo"])).toBe(1);
    expect(pickSheet(sheets, ["part", "repuesto"])).toBe(2);
    expect(pickSheet(sheets, ["people"])).toBe(0);
    expect(pickSheet(sheets, undefined)).toBe(0);
    expect(pickSheet([], ["asset"])).toBe(0);
  });
});

describe("the Excel workbook button (contracts §142)", () => {
  it("saves the template workbook like an export; no button without a template", async () => {
    const { unmount } = mount(vi.fn());
    expect(screen.queryByTestId("xlsx-template")).toBeNull();
    unmount();
    mount(vi.fn(), ["asset"], { name: "assets-template.csv", text: "name,code\n" });
    fireEvent.click(screen.getByTestId("xlsx-template"));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    const [blob, name] = vi.mocked(saveBlob).mock.calls[0] as [Blob, string];
    expect(name).toBe("lk-up-templates.xlsx");
    expect(blob.type).toContain("spreadsheetml");
    const book = readXlsx(new Uint8Array(await blob.arrayBuffer()));
    expect(book.sheets.map((s) => s.name)).toEqual([
      "Read me",
      "Assets",
      "Parts",
      "People",
      "PM schedules",
      "Work orders",
      "Downtime",
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
