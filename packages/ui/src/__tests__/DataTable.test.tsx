import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DataTable, type DataTableColumn } from "../components/DataTable.tsx";

interface Row {
  code: string;
  name: string;
  hours: number;
}

const columns: DataTableColumn<Row>[] = [
  { key: "code", header: "Code", mono: true },
  { key: "name", header: "Name" },
  { key: "hours", header: "Hours", align: "end", render: (row) => row.hours.toFixed(1) },
];

describe("DataTable", () => {
  it("renders headers and one row per record", () => {
    const rows: Row[] = [
      { code: "A-0001", name: "Filler", hours: 2 },
      { code: "A-0002", name: "Capper", hours: 0.5 },
    ];
    render(<DataTable columns={columns} rows={rows} rowKey={(r) => r.code} />);
    expect(screen.getAllByRole("columnheader")).toHaveLength(3);
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("A-0002")).toBeTruthy();
    expect(screen.getByText("0.5")).toBeTruthy();
  });

  it("shows the empty message in a single spanning cell", () => {
    render(<DataTable columns={columns} rows={[]} rowKey={(r) => r.code} empty="Nothing yet" />);
    const cell = screen.getByText("Nothing yet");
    expect(cell.getAttribute("colspan")).toBe("3");
  });
});
