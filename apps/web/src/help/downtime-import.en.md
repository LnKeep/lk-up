---
title: Import downtime
video:
---
Bring the plant's downtime history in from a spreadsheet, one row per stop: a machine, when it
stopped, when it ran again, why. Managers and admins use it, and it needs a connection to the server.

## What you can do

- Choose a **CSV or Excel file** (.csv or .xlsx; a workbook with several sheets asks which
  **Sheet**), or paste rows in **Or paste the rows**. **Download a template** gives a file with the
  right columns; **Excel workbook** saves all the templates as one .xlsx (also at
  lnkeep.tech/up/templates).
- Check the **Columns**: asset (the machine's code or name), started, ended (or minutes / hours
  down), reason, note, work order, site. Each column goes to a field, or is ignored.
- A reason can be a built-in one (breakdown, planned, changeover, no operator, no material, operator
  error, bad material, not specified, other) or your own word: an unknown reason is created on the
  site, as under Settings → Downtime reasons. An empty reason is **Not specified**.
- A row without an end is a stop that is still going: one per machine, and none for a machine that is
  already down.
- Set what to do **When a record already exists** (the same machine at the same start): report it as
  a problem, or update its end, reason, note and work order from the file. The start is never changed.
- Read the **Preview**, then press **Import**. The stops appear in each machine's history and in the
  downtime report.

**Tip:** dates read as `YYYY-MM-DD HH:MM` or `YYYY-MM-DD` (the start of that day; the end of it for
ended), in the site's time zone. A date typed in Excel comes through as such.
