// `/settings/export` (contracts §30; plan 4.2, 7 "export everything, anytime"), manager and up:
// the five datasets as CSV (for a spreadsheet: names, dates in the site's time) or JSON (raw
// fields for another program), for one site or all of the person's sites, work orders, requests
// and downtime within a date range; administrators also get everything they read as one JSON
// file. Online only: the server builds the file from its own state (plan 5.10).

import { Trans, useLingui } from "@lingui/react/macro";
import { moneySiteIds } from "@lkup/schema";
import { Button, Field, Input, PageHeader, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import {
  DATED_DATASETS,
  type ExportDataset,
  type ExportFormat,
  exportPath,
  fetchExport,
  MONEY_DATASETS,
  rangeOf,
} from "../../lib/export.ts";
import { fieldString, useActor, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { AdminTable, RoleGate } from "./shared.tsx";

export function ExportPage() {
  return (
    <RoleGate minimum="manager">
      <ExportScreen />
    </RoleGate>
  );
}

type Status =
  | { kind: "idle" }
  | { kind: "busy"; name: string }
  | { kind: "done"; how: "downloaded" | "shared"; name: string }
  | { kind: "unsupported" }
  | { kind: "error"; text: string };

interface DatasetRow {
  id: ExportDataset;
  title: string;
  description: string;
}

/** The device's own zone: the date inputs mean its calendar when every site is exported. */
function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** `2026-09-27` on the device's calendar. */
function today(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function ExportScreen() {
  const { t } = useLingui();
  const actor = useActor();
  const allSites = useLive("site");
  const sites = useMemo(
    () => allSites.filter((s) => actor?.site_ids.includes(s.entity_id)),
    [allSites, actor],
  );
  // Review M1 of §122: the money files hold the sites where the person sees costs, and no other.
  const moneySites = useMemo(() => (actor ? moneySiteIds(actor) : []), [actor]);
  const seesCosts = moneySites.length > 0;
  const siteId = useId();
  const fromId = useId();
  const toId = useId();
  const deletedId = useId();
  const [site, setSite] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [deleted, setDeleted] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  const zone = site
    ? (fieldString(
        sites.find((s) => s.entity_id === site),
        "timezone",
      ) ?? "UTC")
    : deviceZone();
  const range = rangeOf(fromDate, toDate, zone);
  const badRange = range.from !== null && range.to !== null && range.from >= range.to;
  const busy = status.kind === "busy";
  // The phone app saves through the share sheet; a WebView without it cannot save a file at all.
  const savable = useMemo(() => canSaveFiles(), []);
  const blocked = busy || badRange || !savable;

  const datasets: DatasetRow[] = [
    {
      id: "assets",
      title: t`Assets`,
      description: t`Code, name, kind, status, category, location, parent, maker and serial. The CSV opens in the asset import as it is.`,
    },
    {
      id: "locations",
      title: t`Locations`,
      description: t`Code, name and the full path of every location.`,
    },
    {
      id: "work-orders",
      title: t`Work orders`,
      description: t`Number, status, asset, assignee, dates, cause and action with their failure codes, the request, PM schedule and procedure behind it.`,
    },
    {
      id: "requests",
      title: t`Requests`,
      description: t`Number, status, asset, who reported it, when, and the work order it became.`,
    },
    {
      id: "downtime",
      title: t`Downtime`,
      description: t`Every stop with its start, end, minutes, reason, note and the request and work order.`,
    },
    {
      id: "components",
      title: t`Components`,
      description: t`Serial-numbered components with their part, maker, status and the position they are installed in.`,
    },
    {
      id: "installations",
      title: t`Installations`,
      description: t`Every installation and removal of a component: when, which serial, which position, the work order and who did it.`,
    },
    {
      id: "meters",
      title: t`Meters`,
      description: t`Every meter with its asset, unit, kind and latest reading.`,
    },
    {
      id: "meter-readings",
      title: t`Meter readings`,
      description: t`Every reading with its moment, meter, value, reset mark, work order and who took it.`,
    },
    {
      id: "parts",
      title: t`Parts`,
      description: t`Code, name, maker, part number, unit, cost, minimum, bin, the stock now, category and compatible machines. The CSV opens in the parts import as it is.`,
    },
    {
      id: "movements",
      title: t`Stock movements`,
      description: t`Every receipt, use, return and adjustment with its part, storeroom, quantity, cost, work order and who made it.`,
    },
    {
      id: "labor",
      title: t`Labour`,
      description: t`Every labour entry: the day, the work order, who, minutes, the rate at the time and the cost.`,
    },
    {
      id: "costs",
      title: t`Other costs`,
      description: t`Every additional cost on a work order: when, what for, the amount and the note.`,
    },
    {
      id: "failure-codes",
      title: t`Failure codes`,
      description: t`Every problem, cause and action code with its name, description and whether it is active.`,
    },
    {
      // contracts §58.5
      id: "procedures",
      title: t`Procedures`,
      description: t`Every procedure with its site (or all sites), how many items it checks, whether it is active and when it last changed.`,
    },
    {
      // contracts §80.4
      id: "bom",
      title: t`Bills of materials`,
      description: t`Every machine's bill of materials: the machine, the part, the quantity and its unit, and the note.`,
    },
    {
      // contracts §84.1
      id: "vendors",
      title: t`Vendors`,
      description: t`Every vendor with its site (or all sites), contact person, phone, email, website and note; it imports back on the Vendors page.`,
    },
    {
      // contracts §101.5
      id: "vendor-parts",
      title: t`Vendor prices`,
      description: t`Every part's offer from a vendor: the part, the vendor, the site (or all sites), the vendor's part number, unit price, lead time, minimum order and whether it is preferred; it imports back on the Vendors page.`,
    },
    {
      // contracts §109.6
      id: "part-storeroom-limits",
      title: t`Storeroom limits`,
      description: t`Every part's own minimum and maximum in a storeroom: the part, the site, the storeroom's code and the two limits; it imports back on the Storerooms page.`,
    },
    {
      // contracts §114.4
      id: "part-reservations",
      title: t`Part reservations`,
      description: t`Every part reserved for a work order: the work order, the part, the storeroom, how much was reserved, issued and is still held, and the work order's status.`,
    },
    {
      // contracts §114.4
      id: "stock-counts",
      title: t`Stock counts`,
      description: t`Every inventory count: the site and storeroom, its scope, who started and closed it, how many parts were counted and what the close adjusted, in money.`,
    },
    {
      // contracts §114.4
      id: "stock-count-lines",
      title: t`Stock count lines`,
      description: t`Every count of a part in an inventory count: the day, the storeroom, the part, the quantity counted and who counted it; the last one of a part is its count.`,
    },
    // contracts §122.13: money, so only where costs are shown to the person
    ...(seesCosts
      ? [
          {
            id: "costs-by-gl" as const,
            title: t`Costs by GL code`,
            description: t`Every cost counted against the budget: labour on the day worked, other costs on the day recorded and parts on the day received, each with its GL code, the fiscal year and the order or work order behind it. It adds up to Reports → Budget.`,
          },
        ]
      : []),
  ];

  // The money files are offered only to a person who sees costs somewhere (contracts §118.5).
  const offered = datasets.filter((row) => seesCosts || !MONEY_DATASETS.has(row.id));
  const moneyHere = site === "" ? seesCosts : moneySites.includes(site);
  const moneyPartial = site === "" && moneySites.length < (actor?.site_ids.length ?? 0);
  const blockedFor = (row: DatasetRow): boolean =>
    blocked || (MONEY_DATASETS.has(row.id) && !moneyHere);

  const errorText = (e: unknown): string => {
    if (isSyncError(e)) {
      if (e.status === 403) return t`You may not export this (${e.code}).`;
      return t`The server refused the export (${e.code}).`;
    }
    return t`Export needs a connection to the server. Try again when this device is online.`;
  };

  async function run(dataset: ExportDataset | "everything", format: ExportFormat): Promise<void> {
    // The range does not apply to everything.json.
    if (busy || !savable || (dataset !== "everything" && badRange)) return;
    const fallback = `lkup-${dataset}-${today()}.${format}`;
    setStatus({ kind: "busy", name: fallback });
    try {
      const path = exportPath(dataset, format, {
        site,
        from: range.from,
        to: range.to,
        deleted,
      });
      const file = await fetchExport(path, fallback);
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setStatus({ kind: "unsupported" });
      else if (how === "cancelled") setStatus({ kind: "idle" });
      else setStatus({ kind: "done", how, name: file.name });
    } catch (e) {
      setStatus({ kind: "error", text: errorText(e) });
    }
  }

  return (
    <>
      <PageHeader
        title={t`Export`}
        description={t`Your plant's data as CSV or Excel (xlsx) for a spreadsheet, or JSON for another program.`}
      />
      <p className="ui-muted settings__note">
        <Trans>
          Exports come from the server, so this device must be online. CSV files use the names and
          each site's local time; JSON files keep the raw fields.
        </Trans>
      </p>
      {savable ? null : (
        <p className="settings__note export__error" role="alert" data-testid="export-unsupported">
          <Trans>This device cannot save the file. Export from a desktop browser.</Trans>
        </p>
      )}

      <div className="settings__toolbar export__filters" data-testid="export-filters">
        <Field label={t`Site`} htmlFor={siteId}>
          <Select id={siteId} value={site} onChange={(e) => setSite(e.target.value)}>
            <option value="">{t`All my sites`}</option>
            {sites.map((s) => (
              <option key={s.entity_id} value={s.entity_id}>
                {fieldString(s, "name")}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`From`} htmlFor={fromId}>
          <Input
            id={fromId}
            type="date"
            value={fromDate}
            max={toDate || undefined}
            onChange={(e) => setFromDate(e.target.value)}
          />
        </Field>
        <Field
          label={t`To`}
          htmlFor={toId}
          error={badRange ? t`The end date is before the start date.` : undefined}
        >
          <Input
            id={toId}
            type="date"
            value={toDate}
            min={fromDate || undefined}
            invalid={badRange}
            onChange={(e) => setToDate(e.target.value)}
          />
        </Field>
        <label className="settings__check" htmlFor={deletedId}>
          <input
            id={deletedId}
            type="checkbox"
            checked={deleted}
            onChange={(e) => setDeleted(e.target.checked)}
          />
          <Trans>Include deleted records</Trans>
        </label>
      </div>
      <p className="ui-muted settings__note">
        <Trans>
          The dates apply to work orders and requests (the day they were created) and to downtime
          (the days a stop covers). Empty dates export everything.
        </Trans>
      </p>

      <AdminTable<DatasetRow>
        caption={t`Data to export`}
        rowKey={(row) => row.id}
        rows={offered}
        empty={null}
        columns={[
          {
            key: "data",
            header: t`Data`,
            render: (row) => (
              <span className="export__what">
                <span className="export__title">{row.title}</span>
                <span className="ui-muted export__desc">
                  {row.description}
                  {DATED_DATASETS.has(row.id) && (fromDate || toDate) ? (
                    <>
                      {" "}
                      <Trans>Within the dates above.</Trans>
                    </>
                  ) : null}
                  {MONEY_DATASETS.has(row.id) && !moneyHere ? (
                    <>
                      {" "}
                      <Trans>You do not see costs at this site.</Trans>
                    </>
                  ) : MONEY_DATASETS.has(row.id) && moneyPartial ? (
                    <>
                      {" "}
                      <Trans>Only the sites where you see costs.</Trans>
                    </>
                  ) : null}
                </span>
              </span>
            ),
          },
          {
            key: "actions",
            header: t`Download`,
            actions: true,
            render: (row) => (
              <span className="settings__row-actions">
                <Button
                  size="sm"
                  disabled={blockedFor(row)}
                  aria-label={t`${row.title} as CSV`}
                  data-testid={`export-${row.id}-csv`}
                  onClick={() => void run(row.id, "csv")}
                >
                  CSV
                </Button>
                <Button
                  size="sm"
                  disabled={blockedFor(row)}
                  aria-label={t`${row.title} as JSON`}
                  data-testid={`export-${row.id}-json`}
                  onClick={() => void run(row.id, "json")}
                >
                  JSON
                </Button>
                <Button
                  size="sm"
                  disabled={blockedFor(row)}
                  aria-label={t`${row.title} as Excel`}
                  data-testid={`export-${row.id}-xlsx`}
                  onClick={() => void run(row.id, "xlsx")}
                >
                  xlsx
                </Button>
              </span>
            ),
          },
        ]}
      />

      {actor?.role === "admin" ? (
        <section className="settings__section export__everything" aria-labelledby="export-all">
          <h2 id="export-all" className="settings__subtitle">
            <Trans>Everything</Trans>
          </h2>
          <p className="ui-muted settings__note">
            <Trans>
              Every record you can read, as one JSON file, with the list of photos and files it
              refers to. Keep it next to the backups: it can be read without LineKeeper Up.
            </Trans>
          </p>
          <Button
            variant="primary"
            disabled={busy || !savable}
            data-testid="export-everything"
            onClick={() => void run("everything", "json")}
          >
            <Trans>Everything (JSON)</Trans>
          </Button>
        </section>
      ) : null}

      <p className="export__status" aria-live="polite" data-testid="export-status">
        {status.kind === "busy" ? <Trans>Preparing {status.name}…</Trans> : null}
        {status.kind === "done" && status.how === "downloaded" ? (
          <Trans>Downloaded {status.name}.</Trans>
        ) : null}
        {status.kind === "done" && status.how === "shared" ? (
          <Trans>Shared {status.name}.</Trans>
        ) : null}
        {status.kind === "unsupported" ? (
          <Trans>This device cannot save the file. Export from a desktop browser.</Trans>
        ) : null}
        {status.kind === "error" ? (
          <span className="export__error" role="alert">
            {status.text}
          </span>
        ) : null}
      </p>
    </>
  );
}
