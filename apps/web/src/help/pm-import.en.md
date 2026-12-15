---
title: Import PM schedules
video:
---
Add many preventive maintenance schedules at once from a spreadsheet. For managers and admins, and
it needs a connection to the server.

## What you can do

- Choose a **CSV or Excel file** (.csv or .xlsx; a workbook with several sheets asks which
  **Sheet**) or paste the rows (**Read the pasted rows**); **Excel workbook** saves all five templates as one
  .xlsx with drop-downs and a next-due formula (also at lnkeep.tech/up/templates); **Download a template** shows
  the columns.
- Check **Columns**: each column of the file goes to a field, or is ignored. Pick a **Site for rows
  without one** if you have several sites.
- Write checklist items in one cell, separated by `|`. A leading `!` makes an item required, and
  `#unit:min:max` makes it a number with limits.
- Read the **Preview**: rows with problems (an unknown asset, a bad interval) are skipped.
- Import the clean rows, then **Open the schedules**.

**Tip:** every row adds a new schedule; the import never changes an existing one, so change those
on their own page.
